import { afterEach, describe, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { PlanLimits } from "#/lib/plans";
import { builds, orgs } from "#/db/schema";
import { must } from "#/test/must";
import type { ApiDeps } from "./handler";
import { bundle, isJob, openBundleBuild, putBundle } from "./render-test-support";
import { META, call, idOf, newBuild, openBuild, setup, snapshotForm } from "./test-support";

/** A server whose one plan, `test-plan`, has `limits`, and whose org Acme is on `plan`. */
async function planned(limits: PlanLimits, plan: string | null = "test-plan") {
  const held = await setup();
  await held.db.update(orgs).set({ plan }).where(eq(orgs.id, held.acme.org.id));
  const deps: ApiDeps = { ...held.deps, plans: new Map([["test-plan", limits]]) };
  return { ...held, deps };
}

const open = (deps: ApiDeps, token: string, extra: object = {}) =>
  call(deps, "POST /api/v1/builds", token, newBuild(extra));

const finalise = (deps: ApiDeps, token: string, id: string, shots: number) =>
  call(deps, `POST /api/v1/builds/${id}/finalize`, token, JSON.stringify({ snapshots: shots }));

/** Shots `names` sent to the build with `token`, each answered 200. */
async function put(deps: ApiDeps, token: string, id: string, names: string[]) {
  const answers = await Promise.all(
    names.map((name) =>
      call(deps, `PUT /api/v1/builds/${id}/snapshots`, token, snapshotForm({ ...META, name })),
    ),
  );
  expect(answers.map((answer) => answer.status)).toEqual(names.map(() => 200));
}

/** A build of `shots` shots, sent and not yet finalised. */
async function filled(deps: ApiDeps, token: string, shots: number) {
  const id = await openBuild(deps, token);
  await put(
    deps,
    token,
    id,
    Array.from({ length: shots }, (_, i) => `shot-${i}`),
  );
  return id;
}

/** `deps` with a renderer that takes every job, and the jobs it was handed. */
function rendering(deps: ApiDeps) {
  const jobs: { token: string }[] = [];
  const withRenderer: ApiDeps = {
    ...deps,
    render: {
      url: "http://renderer.test/jobs",
      fetch: async (_url, init) => {
        const job: unknown = JSON.parse(typeof init.body === "string" ? init.body : "null");
        if (isJob(job)) jobs.push(job);
        return new Response(null, { status: 202 });
      },
    },
  };
  return { deps: withRenderer, jobs };
}

const aString: unknown = expect.any(String);

async function statusOf(deps: ApiDeps, id: string) {
  const [row] = await deps.db.select().from(builds).where(eq(builds.id, id));
  return must(row).status;
}

describe("a plan's limits", () => {
  test("are never applied to an org with no plan, an unknown plan, or a limit the plan leaves out", async () => {
    const none = await planned({ buildsPerDay: 0, changedShotsPerMonth: 0 }, null);
    expect((await open(none.deps, none.acme.token)).status).toBe(201);
    const unknown = await planned({ buildsPerDay: 0 }, "no-such-plan");
    expect((await open(unknown.deps, unknown.acme.token)).status).toBe(201);
    const unset = await planned({ retentionDays: 1 });
    expect((await open(unset.deps, unset.acme.token)).status).toBe(201);
    const id = await filled(unset.deps, unset.acme.token, 2);
    expect((await finalise(unset.deps, unset.acme.token, id, 2)).status).toBe(200);
  });

  test("refuse a build with a 402 and the plan_limit code; a skipped build is never refused", async () => {
    const { deps, acme, other } = await planned({ buildsPerDay: 0 });
    const res = await open(deps, acme.token);
    expect(res.status).toBe(402);
    const body: unknown = await res.json();
    expect(body).toEqual({ error: aString, code: "plan_limit" });
    expect(JSON.stringify(body)).not.toContain("test-plan");
    const skipped = await open(deps, acme.token, { skipped: true });
    expect(skipped.status).toBe(201);
    // The limit is Acme's: another org opens as before.
    expect((await open(deps, other.token)).status).toBe(201);
  });
});

describe("shots per build", () => {
  test("refuses a finalise over the limit with a 402 and keeps the build open; at the limit it closes", async () => {
    const { deps, acme } = await planned({ shotsPerBuild: 2 });
    const over = await filled(deps, acme.token, 3);
    const res = await finalise(deps, acme.token, over, 3);
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({
      error:
        "this build holds 3 shots, and its organisation's plan allows 2 shots per build; send the shots in builds of at most 2",
      code: "plan_limit",
    });
    expect(await statusOf(deps, over)).toBe("uploading");
    const at = await filled(deps, acme.token, 2);
    expect((await finalise(deps, acme.token, at, 2)).status).toBe(200);
    expect(await statusOf(deps, at)).not.toBe("uploading");
  });

  test("does not refuse a finalise sent again for a build already past uploading", async () => {
    const { deps, acme } = await planned({ shotsPerBuild: 1 });
    const id = await filled(deps, acme.token, 2);
    const unplanned: ApiDeps = { ...deps, plans: new Map() };
    expect((await finalise(unplanned, acme.token, id, 2)).status).toBe(200);
    expect((await finalise(deps, acme.token, id, 2)).status).toBe(200);
  });

  test("refuses the renderer's finalise of a bundle build over the limit", async () => {
    const held = await planned({ shotsPerBuild: 1 });
    const { deps, jobs } = rendering(held.deps);
    const { acme } = held;
    const id = await openBundleBuild(deps, acme.token);
    expect((await putBundle(deps, id, acme.token, await bundle())).status).toBe(200);
    const handed = await call(
      deps,
      `POST /api/v1/builds/${id}/finalize`,
      acme.token,
      JSON.stringify({ render: true }),
    );
    expect(handed.status).toBe(200);
    const token = must(jobs[0]).token;
    await put(deps, token, id, ["a", "b"]);
    const res = await finalise(deps, token, id, 2);
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code: "plan_limit" });
    expect(await statusOf(deps, id)).toBe("uploading");
  });
});

// The clock is set forward only below: `arrival()` never hands out a time before one it gave.
describe("counted limits", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("builds a day: refused once the org has started that many today, taken again the next UTC day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2031-01-10T22:00:00Z"));
    const { deps, acme } = await planned({ buildsPerDay: 2 });
    // Every build started counts, whatever became of it: one still uploading, one skipped.
    expect((await open(deps, acme.token)).status).toBe(201);
    expect((await open(deps, acme.token, { skipped: true })).status).toBe(201);
    const refused = await open(deps, acme.token);
    expect(refused.status).toBe(402);
    expect(await refused.json()).toEqual({
      error:
        "this organisation has started 2 builds today, and its plan allows 2 builds a day (UTC); new builds are taken again from 2031-01-11 00:00 UTC",
      code: "plan_limit",
    });
    vi.setSystemTime(new Date("2031-01-11T00:00:01Z"));
    expect((await open(deps, acme.token)).status).toBe(201);
  });

  test("changed shots a month: refused once the month's builds found that many, taken again the next UTC month", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2031-02-27T12:00:00Z"));
    const { deps, acme } = await planned({ changedShotsPerMonth: 5 });
    const first = await idOf(await open(deps, acme.token));
    await deps.db
      .update(builds)
      .set({ status: "changes", changedShots: 4 })
      .where(eq(builds.id, first));
    expect((await open(deps, acme.token)).status).toBe(201);
    const second = await idOf(await open(deps, acme.token));
    await deps.db
      .update(builds)
      .set({ status: "passed", changedShots: 1 })
      .where(eq(builds.id, second));
    const refused = await open(deps, acme.token);
    expect(refused.status).toBe(402);
    expect(await refused.json()).toEqual({
      error:
        "this organisation's builds have found 5 changed shots this month, and its plan allows 5 changed shots a month (UTC); new builds are taken again from 2031-03-01 00:00 UTC",
      code: "plan_limit",
    });
    vi.setSystemTime(new Date("2031-03-01T00:00:01Z"));
    expect((await open(deps, acme.token)).status).toBe(201);
  });
});
