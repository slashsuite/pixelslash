import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { beforeEach, describe, expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { builds } from "#/db/schema";
import type { ApiDeps } from "./handler";
import {
  RECONCILE_EVERY_MS,
  reconcileRenderQueue,
  reconcileSometimes,
  resetReconcileThrottle,
} from "./render-reconcile";
import { renderToken } from "./render-token";
import { call, newBuild, setup } from "./test-support";
import { bundle, isJob, openBundleBuild, putBundle } from "./render-test-support";

type RendererState = {
  queuedIds?: string[];
  rendering?: string[];
  spent?: string[];
  healthStatus?: number;
  jobStatus?: number;
  down?: boolean;
};

/**
 * A renderer whose `/health` says it holds `queuedIds` and `rendering` (or answers `healthStatus`,
 * or is down), and whose job endpoint records each job and answers `jobStatus`.
 */
function fakeRenderer(state: RendererState = {}) {
  const jobs: { buildId: string; token: string }[] = [];
  const asked: string[] = [];
  const job = (init: RequestInit) => {
    const sent: unknown = JSON.parse(typeof init.body === "string" ? init.body : "null");
    if (!isJob(sent)) throw new Error(`not a render job: ${JSON.stringify(sent)}`);
    const status = state.jobStatus ?? 202;
    if (status !== 202) return new Response(null, { status });
    jobs.push(sent);
    return new Response(null, { status: 202 });
  };
  const render = {
    url: "http://renderer.test/jobs",
    fetch: async (url: string, init: RequestInit) => {
      asked.push(`${init.method ?? "GET"} ${url}`);
      if (state.down) throw new Error("connect ECONNREFUSED");
      if (url !== "http://renderer.test/health") return job(init);
      const { queuedIds = [], rendering = [], spent = [], healthStatus = 200 } = state;
      return Response.json(
        { queued: queuedIds.length, queuedIds, rendering, spent },
        { status: healthStatus },
      );
    },
  };
  return { render, jobs, asked, state };
}

/** Two minutes ago: past the grace window, well inside the abandoned one. */
const backdate = (db: Awaited<ReturnType<typeof setup>>["db"], id: string, ms = 2 * 60 * 1000) =>
  db
    .update(builds)
    .set({ createdAt: new Date(Date.now() - ms) })
    .where(eq(builds.id, id));

/** A bundle build sent, whose finalise the renderer never took (it was down): a lost build. */
async function lostBuild(deps: ApiDeps, token: string, { sent = true } = {}) {
  const id = await openBundleBuild(deps, token);
  const put = sent ? await putBundle(deps, id, token, await bundle()) : null;
  if (put && put.status !== 200) throw new Error(`the bundle was refused: ${put.status}`);
  return id;
}

describe("a bundle build the renderer lost", () => {
  beforeEach(() => resetReconcileThrottle());

  test("is handed again when its CLI's --wait polls it", async () => {
    const { db, deps: base, acme } = await setup();
    const renderer = fakeRenderer();
    const deps: ApiDeps = { ...base, render: renderer.render };
    const id = await lostBuild(deps, acme.token);
    // Within the grace window it is left to its own finalise.
    expect((await call(deps, `GET /api/v1/builds/${id}`, acme.token)).status).toBe(200);
    expect(renderer.asked).toEqual([]);
    await backdate(db, id);
    // Opening it used this process's look; a poll a throttle window later gets its own.
    resetReconcileThrottle();
    expect((await call(deps, `GET /api/v1/builds/${id}`, acme.token)).status).toBe(200);
    expect(renderer.jobs).toEqual([
      { buildId: id, token: await renderToken("test-image-secret", id) },
    ]);
    const [row] = await db.select().from(builds).where(eq(builds.id, id));
    expect(row?.status).toBe("uploading");
  });

  test("is handed again when the next build is opened, at most once per throttle window", async () => {
    const { db, deps: base, acme } = await setup();
    const renderer = fakeRenderer();
    const deps: ApiDeps = { ...base, render: renderer.render };
    const id = await lostBuild(deps, acme.token);
    await backdate(db, id);
    resetReconcileThrottle();
    expect((await call(deps, "POST /api/v1/builds", acme.token, newBuild())).status).toBe(201);
    expect(renderer.jobs.map((j) => j.buildId)).toEqual([id]);
    // A second build right after does not ask the renderer again.
    await call(deps, "POST /api/v1/builds", acme.token, newBuild());
    expect(renderer.jobs).toHaveLength(1);
    const later = Date.now() + RECONCILE_EVERY_MS + 1;
    expect(await reconcileSometimes(deps, { now: later })).toEqual([id]);
  });

  test("is not handed again while the renderer holds it, within the grace window, or before its bundle is in", async () => {
    const { db, deps: base, acme } = await setup();
    const renderer = fakeRenderer();
    const deps: ApiDeps = { ...base, render: renderer.render };
    const queued = await lostBuild(deps, acme.token);
    const rendering = await lostBuild(deps, acme.token);
    const spent = await lostBuild(deps, acme.token);
    const unsent = await lostBuild(deps, acme.token, { sent: false });
    const fresh = await lostBuild(deps, acme.token);
    const lost = await lostBuild(deps, acme.token);
    await inOrder([queued, rendering, spent, unsent, lost], async (id) => {
      await backdate(db, id);
      return true;
    });
    // Past the abandoned window: the sweep ends it, this leaves it be.
    const old = await lostBuild(deps, acme.token);
    await backdate(db, old, 7 * 60 * 60 * 1000);
    renderer.state.queuedIds = [queued];
    renderer.state.rendering = [rendering];
    renderer.state.spent = [spent];
    expect(await reconcileRenderQueue(deps)).toEqual([lost]);
    expect(renderer.jobs.map((j) => j.buildId)).toEqual([lost]);
    expect(renderer.jobs.map((j) => j.buildId)).not.toContain(fresh);
  });

  test("builds it holds, or whose bundle never came, do not hide a later lost build", async () => {
    const { db, deps: base, acme } = await setup();
    const renderer = fakeRenderer();
    const deps: ApiDeps = { ...base, render: renderer.render };
    const unsent = await Promise.all(
      Array.from({ length: 20 }, () => lostBuild(deps, acme.token, { sent: false })),
    );
    await inOrder(unsent, async (id) => {
      await backdate(db, id, 3 * 60 * 1000);
      return true;
    });
    const lost = await lostBuild(deps, acme.token);
    await backdate(db, lost);
    expect(await reconcileRenderQueue(deps)).toEqual([lost]);
  });

  test("an unreachable renderer, or one that answers 503, changes no build", async () => {
    const { db, deps: base, acme } = await setup();
    const renderer = fakeRenderer({ down: true });
    const deps: ApiDeps = { ...base, render: renderer.render };
    const first = await lostBuild(deps, acme.token);
    const second = await lostBuild(deps, acme.token);
    await backdate(db, first, 3 * 60 * 1000);
    await backdate(db, second);
    expect(await reconcileRenderQueue(deps)).toEqual([]);
    expect(renderer.asked).toEqual(["GET http://renderer.test/health"]);

    renderer.state.down = false;
    renderer.state.healthStatus = 503;
    expect(await reconcileRenderQueue(deps)).toEqual([]);
    expect(renderer.asked.filter((a) => a.startsWith("POST"))).toEqual([]);

    // Its health reads, but its queue is full: the first job is refused and the look ends there.
    renderer.state.healthStatus = 200;
    renderer.state.jobStatus = 503;
    expect(await reconcileRenderQueue(deps)).toEqual([]);
    expect(renderer.asked.filter((a) => a.startsWith("POST"))).toHaveLength(1);
    expect(renderer.jobs).toEqual([]);
    const rows = await db.select().from(builds);
    expect(rows.map((r) => r.status)).toEqual(["uploading", "uploading"]);
    expect(rows.every((r) => r.error === null)).toBe(true);
  });

  test("a server with no renderer never looks", async () => {
    const { deps } = await setup();
    expect(await reconcileRenderQueue(deps)).toEqual([]);
    expect(await reconcileSometimes(deps)).toEqual([]);
  });
});
