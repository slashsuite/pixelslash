import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { describe, expect, onTestFinished, test } from "vitest";
import { memoryStore } from "#/api/test-support";
import { sha, upload } from "#/diff/test-builds";
import { shot } from "#/diff/test-shots";
import { SWEEP_BATCH } from "#/lib/retention";
import { type SweepBlobStore, orgBlobs } from "#/storage/blobs";
import { d1Db, seededStore } from "#/test/store";
import type { Db } from "./db";
import { deleteOrg, purgeDeletedOrgs } from "./org-delete";
import { orgDataMap, orgRowCounts, seedEveryOrgTable } from "./org-data-kit";
import { createOrg, createProject } from "./orgs";
import { builds } from "./schema";

/**
 * The hourly purge of a deleted org, on a local D1 (miniflare), which holds a statement to D1's
 * limits: more builds than one sweep takes, so it runs over several sweeps. The org has a row in
 * every table its delete reaches, read from the schema (`org-data-kit.ts`), and a blob of every
 * kind, so a table or a blob the purge misses fails here. It always deletes: the flag
 * PIXELSLASH_RETENTION_DELETE is not read.
 */

const EXTRA = SWEEP_BATCH + 5;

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
  const { store, data } = memoryStore();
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
  return { db, d1: held.d1, map, before, store, data, org, project, other, otherProject };
}

type Seeded = Awaited<ReturnType<typeof seeded>>;

const keysOf = (fx: Seeded, orgId: string) =>
  [...fx.data.keys()].filter((key) => key.startsWith(`orgs/${orgId}/`)).toSorted();

/** The build id in a key under `prefix`, the org's `builds/` prefix. */
const buildIdOf = (key: string, prefix: string) => key.slice(prefix.length).split("/")[0] ?? "";

/** The org's rows in every table its delete reaches, by table. */
const rowsOf = (fx: Seeded, orgId: string) => orgRowCounts(fx.db, fx.map, orgId);

/** `store`, whose `nth` delete throws, as a Worker cut off mid sweep would stop. */
function failsOnDelete(store: SweepBlobStore, nth: number): SweepBlobStore {
  let deletes = 0;
  return {
    ...store,
    deleteMany: async (keys) => {
      deletes += 1;
      if (deletes === nth) throw new Error("cut off");
      return store.deleteMany(keys);
    },
  };
}

/** The tables where `counts` has no row. */
const empty = (counts: Record<string, number>) => Object.entries(counts).filter(([, n]) => n === 0);

/** Sweep until the org is purged, as the hourly cron would; the number of sweeps it took. */
async function purgeAll(fx: Seeded, sweeps = 1): Promise<number> {
  const done = await purgeDeletedOrgs(fx.db, fx.store, { limit: SWEEP_BATCH });
  if (done.some((p) => p.orgId === fx.org.id && p.purged)) return sweeps;
  if (sweeps > 10) throw new Error("the purge did not finish in 10 sweeps");
  return purgeAll(fx, sweeps + 1);
}

describe(
  `purging a deleted org of more than ${SWEEP_BATCH} builds on a local D1`,
  { timeout: 60_000 },
  () => {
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
      expect(await purgeAll(fx)).toBe(2);
      expect(await rowsOf(fx, fx.org.id)).toEqual(Object.fromEntries(tables.map((t) => [t, 0])));
      expect(keysOf(fx, fx.org.id)).toEqual([]);
      expect(await fx.store.list(`orgs/${fx.org.id}`)).toEqual([]);
      expect(await rowsOf(fx, fx.other.id)).toEqual(otherRows);
      expect(keysOf(fx, fx.other.id)).toEqual(otherKeys);
    });

    test("stopped part way, no blob is left of a build whose row is gone", async () => {
      const fx = await seeded();
      const run = purgeDeletedOrgs(fx.db, failsOnDelete(fx.store, 3), { limit: SWEEP_BATCH });
      await expect(run).rejects.toThrow("cut off");
      const db: Db = fx.db;
      const left = new Set((await db.select({ id: builds.id }).from(builds)).map((b) => b.id));
      const prefix = `orgs/${fx.org.id}/builds/`;
      const orphans = keysOf(fx, fx.org.id)
        .filter((key) => key.startsWith(prefix))
        .filter((key) => !left.has(buildIdOf(key, prefix)));
      expect(orphans).toEqual([]);
      expect((await rowsOf(fx, fx.org.id)).builds).toBe(EXTRA + 1 - 2);
    });
  },
);
