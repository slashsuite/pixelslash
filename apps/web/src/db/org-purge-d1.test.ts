import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { describe, expect, onTestFinished, test } from "vitest";
import { memoryBlobs } from "#/api/test-support";
import { sha, upload } from "#/diff/test-builds";
import { shot } from "#/diff/test-shots";
import { type RawSweepStore, type SweepBlobStore, orgBlobs, rawStore } from "#/storage/blobs";
import { d1Db, seededStore } from "#/test/store";
import type { Db } from "./db";
import { type PurgeCaps, deleteOrg, purgeDeletedOrgs } from "./org-delete";
import { orgDataMap, orgRowCounts, seedEveryOrgTable } from "./org-data-kit";
import { createOrg, createProject } from "./orgs";
import { builds } from "./schema";

/**
 * The hourly purge of a deleted org, on a local D1 (miniflare), which holds a statement to D1's
 * limits: small caps, so it runs over several sweeps. The org has a row in
 * every table its delete reaches, read from the schema (`org-data-kit.ts`), and a blob of every
 * kind, so a table or a blob the purge misses fails here. It always deletes: the flag
 * PIXELSLASH_RETENTION_DELETE is not read.
 */

/** Caps small enough that the org below takes several sweeps. */
const CAPS: PurgeCaps = { orgs: 10, blobPages: 10, builds: 50, buildChunk: 20 };

const EXTRA = 105;

/** A blob of each kind an org's build has, under `builds/<id>/`: diff mask, metrics, flake run, render bundle. */
const BUILD_BLOBS = [
  "home.vs-x.diff.png",
  "home.metrics.json",
  "home.flake-run1.png",
  "bundle.tar.gz",
];

/**
 * Ada's Acme, which she deletes, and Other, which she keeps; each with a real build, a row in every
 * org table and a blob of every kind.
 */
async function seeded() {
  const held = await d1Db();
  onTestFinished(() => held.dispose());
  const { db, user, org, project } = await seededStore<Db>({ db: held.db });
  const other = await createOrg(db, user.id, "Other");
  const otherProject = await createProject(db, user.id, other.id, "web");
  const { store: writable, data } = memoryBlobs();
  const store = rawStore(writable);
  const real = (orgId: string, projectId: string) =>
    upload(
      { db, projectId, scoped: orgBlobs(store, orgId) },
      { branch: "main", commit: sha(1), shots: [{ name: "home", png: shot() }] },
    );
  const [mine, theirs] = [await real(org.id, project.id), await real(other.id, otherProject.id)];
  const map = await orgDataMap(db);
  await seedEveryOrgTable(db, map, org.id, user.id);
  await seedEveryOrgTable(db, map, other.id, user.id);
  await Promise.all(
    [
      [org.id, mine.id],
      [other.id, theirs.id],
    ].flatMap(([orgId = "", buildId = ""]) =>
      BUILD_BLOBS.map((name) =>
        orgBlobs(store, orgId).put(
          `builds/${buildId}/${name}`,
          new ArrayBuffer(4),
          "application/octet-stream",
        ),
      ),
    ),
  );
  // The rest are bare rows, a blob each under the build's prefix, inserted a few at a time.
  const ids = Array.from({ length: EXTRA }, (_, i) => `bare-${String(i).padStart(3, "0")}`);
  const chunks = Array.from({ length: Math.ceil(ids.length / 10) }, (_, i) =>
    ids.slice(i * 10, i * 10 + 10),
  );
  await inOrder(chunks, async (chunk) => {
    await db
      .insert(builds)
      .values(chunk.map((id) => ({ id, projectId: project.id, commitSha: sha(2), branch: "b" })));
    return true;
  });
  for (const id of ids) data.set(`orgs/${org.id}/builds/${id}/diff.png`, new ArrayBuffer(4));
  data.set(`orgs/${org.id}/images/loose`, new ArrayBuffer(4));
  const before = await orgRowCounts(db, map, org.id);
  await deleteOrg(db, user.id, org.id, "Acme");
  return {
    db,
    d1: held.d1,
    map,
    before,
    store,
    writable,
    data,
    user,
    org,
    project,
    other,
    otherProject,
  };
}

type Seeded = Awaited<ReturnType<typeof seeded>>;

const keysOf = (fx: Seeded, orgId: string) =>
  [...fx.data.keys()].filter((key) => key.startsWith(`orgs/${orgId}/`)).toSorted();

/** The org's rows in every table its delete reaches, by table. */
const rowsOf = (fx: Seeded, orgId: string) => orgRowCounts(fx.db, fx.map, orgId);

/** `store`, whose deletes of `orgId`'s blobs throw, as an R2 outage for one org would. */
function failsFor(store: SweepBlobStore, orgId: string): RawSweepStore {
  return rawStore({
    ...store,
    deleteMany: async (keys) => {
      if (keys.some((key) => key.startsWith(`orgs/${orgId}/`))) throw new Error("r2 refused");
      return store.deleteMany(keys);
    },
  });
}

/** The tables where `counts` has no row. */
const empty = (counts: Record<string, number>) => Object.entries(counts).filter(([, n]) => n === 0);

/** Sweep until the org is purged, as the hourly cron would; the number of sweeps it took. */
async function purgeAll(fx: Seeded, sweeps = 1): Promise<number> {
  const done = await purgeDeletedOrgs(fx.db, fx.store, CAPS);
  if (done.some((p) => p.orgId === fx.org.id && p.purged)) return sweeps;
  if (sweeps > 10) throw new Error("the purge did not finish in 10 sweeps");
  return purgeAll(fx, sweeps + 1);
}

describe("purging a deleted org over several sweeps on a local D1", { timeout: 60_000 }, () => {
  test("sweeps until no row and no blob of it is left, and the other org is untouched", async () => {
    const fx = await seeded();
    const otherRows = await rowsOf(fx, fx.other.id);
    const otherKeys = keysOf(fx, fx.other.id);
    expect(await fx.d1.prepare("PRAGMA foreign_keys").first()).toEqual({ foreign_keys: 1 });
    const tables = fx.map.reached.map((t) => t.name);
    expect(Object.keys(fx.before).toSorted()).toEqual(tables.toSorted());
    expect(empty(fx.before)).toEqual([]);
    expect(empty(otherRows)).toEqual([]);
    expect(fx.before["builds"]).toBe(EXTRA + 1);
    const keys = keysOf(fx, fx.org.id);
    const kinds = ["/images/", ".diff.png", ".metrics.json", ".flake-run1.png", "/bundle.tar.gz"];
    expect(kinds.filter((kind) => !keys.some((key) => key.includes(kind)))).toEqual([]);
    expect(await purgeAll(fx)).toBe(3);
    expect(await rowsOf(fx, fx.org.id)).toEqual(Object.fromEntries(tables.map((t) => [t, 0])));
    expect(keysOf(fx, fx.org.id)).toEqual([]);
    expect(await fx.store.list(`orgs/${fx.org.id}`)).toEqual([]);
    expect(await rowsOf(fx, fx.other.id)).toEqual(otherRows);
    expect(keysOf(fx, fx.other.id)).toEqual(otherKeys);
  });

  test("an org whose purge throws does not stop another deleted org's", async () => {
    const fx = await seeded();
    await deleteOrg(fx.db, fx.user.id, fx.other.id, "Other");
    const done = await purgeDeletedOrgs(fx.db, failsFor(fx.writable, fx.org.id));
    expect(done.find((p) => p.orgId === fx.org.id)?.error).toEqual(new Error("r2 refused"));
    expect(done.find((p) => p.orgId === fx.other.id)?.purged).toBe(true);
    expect(keysOf(fx, fx.other.id)).toEqual([]);
    expect((await rowsOf(fx, fx.org.id)).builds).toBe(EXTRA + 1);
  });
});
