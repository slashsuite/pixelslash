import { drizzle as drizzleD1 } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { describe, expect, onTestFinished, test } from "vitest";
import { type BlobPage, type SweepBlobStore, rawStore } from "#/storage/blobs";
import { d1Db, seededStore } from "#/test/store";
import type { Db } from "./db";
import { type OrgPurge, PURGE_CAPS, deleteOrg, purgeDeletedOrgs } from "./org-delete";
import { createOrg, createProject } from "./orgs";
import { builds, orgs } from "./schema";

/**
 * How many hourly sweeps the purge of a very big deleted org takes, and what each sweep spends, on a
 * local D1 (miniflare) and a fake blob store that pages as R2 does. The owner is told a day, so the
 * biggest org we plan for (20,000 builds, 50 blobs each) must be gone within 24 sweeps, and a small
 * org deleted after it must not wait behind it. What this cannot show is CPU time and R2's latency
 * under Workers: those are read from the Worker's logs after a deploy.
 */

const BIG_BUILDS = 20_000;
const BLOBS_PER_BUILD = 50;
/** The time the owner is promised: a day of hourly sweeps. */
const PROMISED_SWEEPS = 24;
/** R2's page and delete batch. */
const R2_PAGE = 1000;

/**
 * A blob store over a fixed set of keys, in R2's order, that counts its calls. Deleted keys are
 * skipped from where the last listing of a directory began, so a million keys list quickly.
 */
function countingStore(keys: string[]) {
  const sorted = keys.toSorted();
  const gone = new Set<string>();
  const calls = { list: 0, delete: 0 };
  const liveFrom = new Map<string, number>();
  const lowerBound = (prefix: string) => {
    let [lo, hi] = [0, sorted.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((sorted[mid] ?? "") < prefix) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  /** The first index from `at` whose key is not deleted. */
  const firstLive = (at: number): number =>
    at < sorted.length && gone.has(sorted[at] ?? "") ? firstLive(at + 1) : at;
  /** Up to a page of live keys under `prefix` from `at`, and whether more follow. */
  const pageFrom = (prefix: string, at: number, blobs: BlobPage["blobs"]): BlobPage => {
    const next = firstLive(at);
    const key = sorted[next];
    if (key === undefined || !key.startsWith(prefix)) return { blobs, more: false };
    if (blobs.length === R2_PAGE) return { blobs, more: true };
    blobs.push({ key, size: 4 });
    return pageFrom(prefix, next + 1, blobs);
  };
  const store: SweepBlobStore = {
    put: async () => {},
    get: async () => null,
    has: async (key) => sorted.includes(key) && !gone.has(key),
    delete: async (key) => void gone.add(key),
    list: async () => {
      throw new Error("the purge lists a page at a time");
    },
    listPage: async (dir): Promise<BlobPage> => {
      calls.list += 1;
      const prefix = `${dir}/`;
      const from = firstLive(Math.max(lowerBound(prefix), liveFrom.get(prefix) ?? 0));
      liveFrom.set(prefix, from);
      return pageFrom(prefix, from, []);
    },
    deleteMany: async (batch) => {
      calls.delete += Math.ceil(batch.length / R2_DELETE_MAX);
      for (const key of batch) gone.add(key);
    },
  };
  const left = (orgId: string) =>
    sorted.filter((key) => key.startsWith(`orgs/${orgId}/`) && !gone.has(key)).length;
  return { store: rawStore(store), calls, left };
}

/** R2 deletes at most this many keys in one call (`r2SweepStore` splits a longer list). */
const R2_DELETE_MAX = 1000;

/** `d1` behind Drizzle, counting every statement prepared on it. */
function countingDb(d1: D1Database) {
  const count = { statements: 0 };
  const counted = new Proxy(d1, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop);
      if (prop === "prepare")
        return (query: string) => {
          count.statements += 1;
          return target.prepare(query);
        };
      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  });
  const db: Db = drizzleD1(counted);
  return { db, count };
}

/** What one sweep spent at most, from `PURGE_CAPS` (the counts in its comment). */
const MAX_R2_CALLS = 2 * PURGE_CAPS.blobPages;
const MAX_D1_STATEMENTS =
  1 + Math.ceil(PURGE_CAPS.builds / PURGE_CAPS.buildChunk) + 2 * PURGE_CAPS.orgs;

type Spent = { done: OrgPurge[]; r2: number; d1: number };

/** Sweep until `orgId` is purged, or twice the promised sweeps have run; what each sweep did and spent. */
async function sweepUntilPurged(
  orgId: string,
  sweep: () => Promise<Spent>,
  soFar: Spent[] = [],
): Promise<Spent[]> {
  const all = [...soFar, await sweep()];
  const purged = all.at(-1)?.done.some((p) => p.orgId === orgId && p.purged) ?? false;
  if (purged || all.length >= 2 * PROMISED_SWEEPS) return all;
  return sweepUntilPurged(orgId, sweep, all);
}

describe("the purge of a very big deleted org", { timeout: 120_000 }, () => {
  test(`${BIG_BUILDS} builds and ${BIG_BUILDS * BLOBS_PER_BUILD} blobs go within a day, and a small org deleted after it goes in the first sweep`, async () => {
    const held = await d1Db();
    onTestFinished(() => held.dispose());
    const { db, user, org: big, project } = await seededStore<Db>({ db: held.db, org: "Big" });
    await held.d1
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
         INSERT INTO builds (id, project_id, commit_sha, branch)
         SELECT printf('big-%05d', i), ?2, ?3, 'b' FROM n`,
      )
      .bind(BIG_BUILDS - 1, project.id, "a".repeat(40))
      .run();
    const small = await createOrg(db, user.id, "Small");
    const smallProject = await createProject(db, user.id, small.id, "web");
    const smallBuilds = Array.from({ length: 5 }, (_, i) => `small-${i}`);
    await db.insert(builds).values(
      smallBuilds.map((id) => ({
        id,
        projectId: smallProject.id,
        commitSha: "b".repeat(40),
        branch: "b",
      })),
    );
    const keys = Array.from({ length: BIG_BUILDS * BLOBS_PER_BUILD }, (_, i) => {
      const build = `big-${String(Math.floor(i / BLOBS_PER_BUILD)).padStart(5, "0")}`;
      return `orgs/${big.id}/builds/${build}/s${i % BLOBS_PER_BUILD}.png`;
    });
    for (const id of smallBuilds) keys.push(`orgs/${small.id}/builds/${id}/home.png`);
    keys.push(`orgs/${small.id}/images/loose`);
    const blobs = countingStore(keys);
    await deleteOrg(db, user.id, big.id, "Big");
    await deleteOrg(db, user.id, small.id, "Small");
    // Big was deleted first, by a clear margin, so it heads every sweep.
    await db
      .update(orgs)
      .set({ deletedAt: new Date(Date.now() - 60_000) })
      .where(eq(orgs.id, big.id));

    const { db: counted, count } = countingDb(held.d1);
    const spent = await sweepUntilPurged(big.id, async () => {
      const [r2, d1] = [blobs.calls.list + blobs.calls.delete, count.statements];
      const done = await purgeDeletedOrgs(counted, blobs.store);
      return { done, r2: blobs.calls.list + blobs.calls.delete - r2, d1: count.statements - d1 };
    });
    const sweeps = spent.length;

    expect(spent[0]?.done.find((p) => p.orgId === small.id)?.purged).toBe(true);
    expect(spent.flatMap((s) => s.done).filter((p) => p.error !== undefined)).toEqual([]);
    expect(spent.at(-1)?.done.find((p) => p.orgId === big.id)?.purged).toBe(true);
    expect(sweeps).toBe(4);
    expect(sweeps).toBeLessThanOrEqual(PROMISED_SWEEPS);
    // Every sweep spent something, and none more than the caps allow.
    expect(Math.min(...spent.map((s) => s.r2))).toBeGreaterThan(0);
    expect(Math.min(...spent.map((s) => s.d1))).toBeGreaterThan(0);
    expect(Math.max(...spent.map((s) => s.r2))).toBeLessThanOrEqual(MAX_R2_CALLS);
    expect(Math.max(...spent.map((s) => s.d1))).toBeLessThanOrEqual(MAX_D1_STATEMENTS);
    expect(blobs.left(big.id)).toBe(0);
    expect(blobs.left(small.id)).toBe(0);
    const read: Db = db;
    expect(await read.select({ id: orgs.id }).from(orgs)).toEqual([]);
    expect(await read.select({ id: builds.id }).from(builds)).toEqual([]);
  });
});
