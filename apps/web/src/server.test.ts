import { eq } from "drizzle-orm";
import { describe, expect, test, vi } from "vitest";
import { ABANDONED_AFTER_MS, ABANDONED_REASON } from "#/db/abandoned";
import { must } from "#/test/must";
import { deleteOrg } from "#/db/org-delete";
import { createOrg } from "#/db/orgs";
import { builds, orgs } from "#/db/schema";
import { DAY_MS } from "#/lib/retention";
import { memoryD1, seededStore } from "#/test/store";

// The Worker reads its bindings from `cloudflare:workers`, which Node does not have: the test hands it
// a D1 binding over in-memory SQLite and an R2 bucket over a map, and the Worker's own env module reads
// them. Not `d1Db()`: booting workerd took 3 to 4 of the default 5 seconds, so a loaded run timed out.
const bindings = vi.hoisted(() => ({ env: {} as Record<string, unknown> }));
vi.mock("cloudflare:workers", () => bindings);
vi.mock("@tanstack/react-start/server-entry", () => ({ default: { fetch: () => new Response() } }));
const reported = vi.hoisted(() => vi.fn());
vi.mock("#/server/sentry", async (original) => ({
  ...(await original<typeof import("#/server/sentry")>()),
  reportError: reported,
}));

type Listed = { key: string; size: number; uploaded: Date };

/** The slice of an R2 bucket the sweep uses, over a map; any delete is refused unless `deletes`. */
function r2Bucket(objects: Map<string, Listed>, { deletes = false } = {}) {
  return {
    head: async (key: string) => objects.get(key) ?? null,
    get: async () => null,
    put: async () => {
      throw new Error("the sweep writes no blob");
    },
    delete: async (keys: string | string[]) => {
      if (!deletes) throw new Error("deleting is off: nothing may be deleted");
      for (const key of [keys].flat()) objects.delete(key);
    },
    list: async ({ prefix }: { prefix: string }) => ({
      objects: [...objects.values()].filter((o) => o.key.startsWith(prefix)),
      truncated: false,
    }),
  };
}

/** `d1`, except that the read of the orgs' plans fails. */
function withoutPlans(d1: ReturnType<typeof memoryD1>["d1"]) {
  const prepare = (query: string) => {
    if (query.includes('"orgs"."plan" is not null')) throw new Error("D1 is down");
    return d1.prepare(query);
  };
  return new Proxy(d1, {
    get: (target, prop, receiver): unknown =>
      prop === "prepare" ? prepare : Reflect.get(target, prop, receiver),
  });
}

const env = (d1: ReturnType<typeof memoryD1>, blobs: ReturnType<typeof r2Bucket>) => ({
  DB: d1.d1,
  BLOBS: blobs,
  GITHUB_OAUTH_BASE: "https://github.com",
  GITHUB_API_BASE: "https://api.github.com",
});

/** One scheduled run of the Worker; the module is imported once and reads `bindings.env` as it runs. */
async function scheduled() {
  const { default: worker } = await import("./server");
  await Reflect.apply(must(worker.scheduled, "the scheduled handler"), worker, [{}, {}, {}]);
}

describe("the Worker's scheduled sweep", () => {
  test("with retention off it still ends an abandoned build, and deletes nothing", async () => {
    const d1 = memoryD1();
    const { db, org, project } = await seededStore({ db: d1.db });
    await db.insert(builds).values({
      id: "gone",
      projectId: project.id,
      commitSha: "abc",
      branch: "feat/x",
      status: "uploading",
      createdAt: new Date(Date.now() - ABANDONED_AFTER_MS - 60 * 60 * 1000),
    });
    // An image no shot names: the orphan sweep lists it, and with deleting off leaves it.
    const key = `orgs/${org.id}/images/ab.png`;
    const objects = new Map([[key, { key, size: 4, uploaded: new Date(0) }]]);
    bindings.env = env(d1, r2Bucket(objects));
    const logged = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await scheduled();

    const [row] = await db.select().from(builds).where(eq(builds.id, "gone"));
    expect(row).toMatchObject({ status: "errored", error: ABANDONED_REASON });
    expect([...objects.keys()]).toEqual([key]);
    expect(logged).toHaveBeenCalledWith(
      expect.stringMatching(/^orphaned images dry run: would delete 1,/),
    );
  });

  test("with retention off it still purges an org its owner deleted, and leaves another org's blobs", async () => {
    const d1 = memoryD1();
    const { db, user, org, project } = await seededStore({ db: d1.db });
    const other = await createOrg(db, user.id, "Other");
    await db.insert(builds).values({
      id: "deleted-org-build",
      projectId: project.id,
      commitSha: "abc",
      branch: "main",
      status: "passed",
    });
    const theirs = `orgs/${org.id}/images/ab.png`;
    const kept = `orgs/${other.id}/images/cd.png`;
    const objects = new Map(
      [theirs, `orgs/${org.id}/builds/x/page.png`, kept].map((key) => [
        key,
        { key, size: 4, uploaded: new Date() },
      ]),
    );
    await deleteOrg(db, user.id, org.id, "Acme");
    bindings.env = env(d1, r2Bucket(objects, { deletes: true }));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await scheduled();

    expect(await db.select().from(orgs).where(eq(orgs.id, org.id))).toEqual([]);
    expect(await db.select().from(builds).where(eq(builds.projectId, project.id))).toEqual([]);
    expect([...objects.keys()]).toEqual([kept]);
    expect((await db.select().from(orgs)).map((o) => o.id)).toEqual([other.id]);
  });

  test("when the orgs' plans cannot be read it skips the retention sweep, reports it and runs the sweeps after it", async () => {
    const d1 = memoryD1();
    const { db, user, org, project } = await seededStore({ db: d1.db });
    const gone = await createOrg(db, user.id, "Gone");
    await deleteOrg(db, user.id, gone.id, "Gone");
    // Past the global window: a sweep that ran without the plans would delete it.
    await db.insert(builds).values({
      id: "old",
      projectId: project.id,
      commitSha: "abc",
      branch: "feat/x",
      status: "passed",
      createdAt: new Date(Date.now() - 400 * DAY_MS),
    });
    const orphan = `orgs/${org.id}/images/ab.png`;
    const objects = new Map([[orphan, { key: orphan, size: 4, uploaded: new Date(0) }]]);
    bindings.env = {
      ...env(d1, r2Bucket(objects, { deletes: true })),
      DB: withoutPlans(d1.d1),
      PIXELSLASH_RETENTION_DAYS: "14",
      PIXELSLASH_RETENTION_DELETE: "true",
    };
    reported.mockClear();
    const logged = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await scheduled();

    expect((await db.select().from(builds)).map((b) => b.id)).toEqual(["old"]);
    expect(logged).toHaveBeenCalledWith(
      expect.stringMatching(/^retention sweep skipped: cannot read the orgs' plans: /),
    );
    expect(reported.mock.calls).toEqual([[expect.any(Error), { sweep: "retention" }]]);
    expect([...objects.keys()]).toEqual([]);
    expect((await db.select().from(orgs)).map((o) => o.id)).toEqual([org.id]);
  });
});

describe("the Worker's Explain queue", () => {
  test("forwards even an empty batch and waits for the selected consumer", async () => {
    const d1 = memoryD1();
    const { org } = await seededStore({ db: d1.db });
    const key = `orgs/${org.id}/images/a`;
    const bucket = r2Bucket(new Map([[key, { key, size: 1, uploaded: new Date() }]]));
    bindings.env = {
      ...env(d1, bucket),
      MODEL_KEY_SECRET: "test",
      PIXELSLASH_PUBLIC_URL: "https://web.invalid",
    };
    const { default: worker } = await import("./server");
    const queue = must(worker.queue);
    const modelFetch = vi.fn(async () => new Response());
    const getter = vi.spyOn(await import("#/server/env"), "modelFetch").mockReturnValue(modelFetch);
    const consume = vi
      .spyOn(await import("#/ai/explain-queue"), "consumeExplain")
      .mockResolvedValue(undefined);
    try {
      const empty = [] as const;
      await Reflect.apply(queue, worker, [{ messages: empty }, {}, {}]);
      const [deps, batch] = must(consume.mock.calls[0]);
      expect(batch).toBe(empty);
      expect(await deps.db.select().from(orgs)).toMatchObject([{ id: org.id }]);
      expect(await deps.blobs(org.id).has("images/a")).toBe(true);
      expect(await deps.blobs("other").has("images/a")).toBe(false);
      expect(deps.modelKeySecret).toBe("test");
      expect(deps.modelFetch).toBe(modelFetch);
      expect(deps.checkRuns?.publicUrl).toBe("https://web.invalid");
      expect(Reflect.get(must(deps.checkRuns), "db")).toBe(deps.db);
      const messages = ["one", "two"].map((body) => ({
        body,
        attempts: 1,
        ack: vi.fn(),
        retry: vi.fn(),
      }));
      const originals = [...messages];
      const pending = Promise.withResolvers<void>();
      consume.mockReturnValueOnce(pending.promise);
      const result: unknown = Reflect.apply(queue, worker, [{ messages }, {}, {}]);
      expect(must(consume.mock.calls[1])[1]).toBe(messages);
      const error = new Error("delivery failed");
      pending.reject(error);
      await expect(result).rejects.toBe(error);
      expect(messages.map((m) => m.body)).toEqual(["one", "two"]);
      for (const [index, message] of originals.entries()) {
        expect(messages[index]).toBe(message);
        expect(message.ack).not.toHaveBeenCalled();
        expect(message.retry).not.toHaveBeenCalled();
      }
    } finally {
      consume.mockRestore();
      getter.mockRestore();
    }
  });
});
