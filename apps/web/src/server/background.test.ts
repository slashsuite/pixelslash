import { eq } from "drizzle-orm";
import { afterEach, expect, test, vi } from "vitest";
import type { consumeExplain } from "#/ai/explain-queue";
import { memoryBlobs } from "#/api/test-support";
import type { syncEnded } from "#/api/abandoned";
import type { Db } from "#/db/db";
import { deleteOrg } from "#/db/org-delete";
import { createOrg } from "#/db/orgs";
import { builds, orgs } from "#/db/schema";
import { DAY_MS } from "#/lib/retention";
import { rawStore } from "#/storage/blobs";
import { must } from "#/test/must";
import { seededStore, testDb } from "#/test/store";
import { runExplainBatch, runScheduled } from "./background";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function provider(name: string) {
  const { db, org, user, project } = await seededStore({ db: testDb() });
  const { store, data } = memoryBlobs();
  const raw = rawStore(store);
  const checks = { db, app: null, token: null, publicUrl: `https://${name}.invalid` };
  const fetchModel = vi.fn(async () => new Response());
  const post = vi.fn(async () => undefined);
  const deps = {
    database: () => db,
    checkRunDeps: vi.fn((selected: Db) => {
      expect(selected).toBe(db);
      return checks;
    }),
    blobStore: () => raw,
    modelKeySecret: () => name,
    modelFetch: () => fetchModel,
    consumeExplain: vi.fn<typeof consumeExplain>().mockResolvedValue(undefined),
    syncEnded: vi.fn<typeof syncEnded>().mockResolvedValue(undefined),
    sweepStore: vi.fn(() => raw),
    databaseBytes: vi.fn(async () => ({ ok: true as const, value: 8e9 })),
    alertWebhookUrl: (): string | undefined => undefined,
    webhookPost: vi.fn(() => post),
    retentionDays: vi.fn(() => 7),
    retentionMainDays: () => 14,
    retentionDelete: () => false,
    plans: () => new Map([["long", { retentionDays: 30 }]]),
    reportError: vi.fn(),
  };
  const build = (
    id: string,
    age: number,
    branch = "feature",
    status: "passed" | "uploading" = "passed",
  ) =>
    db.insert(builds).values({
      id,
      projectId: project.id,
      commitSha: id,
      branch,
      status,
      createdAt: new Date(Date.now() - age * DAY_MS),
    });
  return { name, db, org, user, data, store, checks, fetchModel, post, deps, build };
}

test("a suspended sync keeps its own database, alert marks, windows and purge errors", async () => {
  const logged = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.setSystemTime(new Date("2026-10-28T12:00:00Z"));
  const a = await provider("a");
  const b = await provider("b");
  await a.build("stale", 1, "feature", "uploading");
  await a.build("feature", 20);
  await a.build("expired", 40);
  await a.build("main", 20, "main");
  await a.build("recent-main", 10, "main");
  await a.build("newest", 2, "main");
  await a.db.update(orgs).set({ plan: "long" }).where(eq(orgs.id, a.org.id));
  const gone = await createOrg(a.db, a.user.id, "Gone");
  await deleteOrg(a.db, a.user.id, gone.id, "Gone");
  const failure = new Error("cannot list deleted org");
  vi.spyOn(a.store, "listPage").mockRejectedValue(failure);
  await b.build("old", 10);
  const list = vi.spyOn(b.store, "list");
  const purge = vi.spyOn(b.store, "listPage");
  const deleted = await createOrg(b.db, b.user.id, "Deleted");
  await deleteOrg(b.db, b.user.id, deleted.id, "Deleted");
  const key = `orgs/${b.org.id}/images/`;
  for (let i = 0; i < 1001; i++) b.data.set(key + i, new ArrayBuffer(1));
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  a.deps.syncEnded.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
  });
  const active = {
    ...a.deps,
    alertWebhookUrl: () => "https://a.invalid/hook",
    retentionDelete: () => true,
  };
  const first = runScheduled(active);
  await started.promise;
  expect(a.deps.syncEnded).toHaveBeenCalledWith(a.checks, ["stale"]);
  expect(await a.db.select().from(builds).where(eq(builds.id, "stale"))).toMatchObject([
    { status: "errored" },
  ]);
  expect(a.deps.sweepStore).not.toHaveBeenCalled();
  await runScheduled(b.deps);
  expect(b.deps.checkRunDeps).not.toHaveBeenCalled();
  expect(b.deps.syncEnded).not.toHaveBeenCalled();
  expect(b.deps.webhookPost).not.toHaveBeenCalled();
  expect(b.data.size).toBe(1001);
  expect(list).toHaveBeenCalledWith(`orgs/${b.org.id}/images`);
  expect(must(list.mock.invocationCallOrder.at(-1))).toBeLessThan(
    must(purge.mock.invocationCallOrder[0]),
  );
  expect(logged).toHaveBeenCalledWith(
    expect.stringMatching(/^orphaned images dry run: would delete 1000,/),
  );
  expect(await b.db.select().from(builds)).toMatchObject([{ id: "old" }]);
  expect(await b.db.select().from(orgs)).toMatchObject([{ id: b.org.id }]);
  release.resolve();
  await first;
  expect(a.deps.webhookPost).toHaveBeenCalledWith("https://a.invalid/hook");
  expect(a.post).toHaveBeenCalledWith(expect.objectContaining({ bytes: 8e9 }));
  expect(a.post).toHaveBeenCalledBefore(a.deps.retentionDays);
  expect([...a.data.keys()]).toEqual(["ops/size-alert/2026-10-28"]);
  expect((await a.db.select().from(builds)).map((row) => row.id).toSorted()).toEqual([
    "feature",
    "newest",
    "recent-main",
    "stale",
  ]);
  expect(a.deps.reportError).toHaveBeenCalledWith(failure, { sweep: "org-purge", orgId: gone.id });
  expect(b.deps.reportError).not.toHaveBeenCalled();
  await runScheduled(active);
  expect(a.post).toHaveBeenCalledTimes(1);
  await runScheduled({ ...b.deps, retentionDelete: () => true });
  expect(await b.db.select().from(builds)).toEqual([]);
  expect(b.data.size).toBe(1);
});

test("a rejected sync aborts before storage or alerts", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const a = await provider("a");
  await a.build("lost", 1, "feature", "uploading");
  const error = new Error("sync failed");
  a.deps.syncEnded.mockRejectedValueOnce(error);
  await expect(runScheduled(a.deps)).rejects.toBe(error);
  expect(a.deps.sweepStore).not.toHaveBeenCalled();
  expect(a.deps.databaseBytes).not.toHaveBeenCalled();
});

const delivery = (body: string) => ({ body, attempts: 1, ack: vi.fn(), retry: vi.fn() });

test("overlapping deliveries retain their providers and leave settlement to the consumer", async () => {
  const a = await provider("a");
  const b = await provider("b");
  const messages = [delivery("one"), delivery("two")];
  const empty = [] as const;
  const originals = [...messages];
  const pending = Promise.withResolvers<void>();
  a.deps.consumeExplain.mockReturnValueOnce(pending.promise);
  const first = runExplainBatch(a.deps, messages);
  await runExplainBatch(b.deps, empty);
  async function verify(p: typeof a, batch: readonly unknown[]) {
    const [consumer, received] = must(p.deps.consumeExplain.mock.calls[0], "consumer call");
    expect(received).toBe(batch);
    expect(consumer.db).toBe(p.db);
    expect(consumer.checkRuns).toBe(p.checks);
    expect(consumer.modelKeySecret).toBe(p.name);
    expect(consumer.modelFetch).toBe(p.fetchModel);
    await consumer.blobs("org").put(p.name, new ArrayBuffer(1), "image/png");
    expect([...p.data.keys()]).toEqual([`orgs/org/${p.name}`]);
  }
  await verify(a, messages);
  await verify(b, empty);
  const error = new Error("consume failed");
  pending.reject(error);
  await expect(first).rejects.toBe(error);
  expect(messages.map((m) => m.body)).toEqual(["one", "two"]);
  for (const [index, message] of originals.entries()) {
    expect(messages[index]).toBe(message);
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).not.toHaveBeenCalled();
  }
});
