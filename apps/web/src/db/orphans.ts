import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { and, eq, inArray, isNotNull, isNull, like } from "drizzle-orm";
import { DAY_MS } from "#/lib/retention";
import type { SweepBlobStore } from "#/storage/blobs";
import { chunk } from "./chunks";
import type { Db } from "./db";
import { clearDeleting, markDeleting } from "./image-deletes";
import { builds, flakes, orgs, projects, snapshots } from "./schema";

/**
 * Orphaned images: an image stored by its hash (`images/<sha256>.png`, PS-424) is the org's, shared by
 * every shot that sent those bytes, so deleting a build leaves it. Once no `snapshots` row names it (as
 * `image_key`, `baseline_key` or `main_baseline_key`), nothing can read it again: a by-hash upload
 * is only taken for an image a row still names (`heldImages`). A flaky shot's evidence names images too
 * (the shot and its re-captures, shown on the flaky shot's page), and keeps them the same way. The orphan
 * sweep finds the rest and, when told to, deletes them.
 *
 * Guards against an upload in flight. An image put less than a day ago is never a candidate: an
 * upload puts the blob before it writes the row. Just before deleting, the rows are read again for
 * exactly the keys about to go. That leaves an upload that names a blob it did not put (it found it
 * stored with `has`, or sent only its hash) and writes its row after that second read. So the sweep
 * marks each key in `image_deletes` before the second read and clears the marks after the delete,
 * and such an upload reads the marks after it has written its row (`reuseRefused` and
 * `refusedByHash` in image-deletes.ts). Each side awaits its write before its read, and D1 and
 * SQLite apply statements in the order they arrive, so the sweep sees the row and keeps the image,
 * or the upload sees the mark, or the sweep's clear came before the upload's read, and so did its
 * delete. An upload with the bytes then waits for the mark to go (at most `SWEEP_WAIT_MS`), or
 * finds no mark and the blob gone, and puts them again; one with only the hash, marked or no longer
 * named by a finished build, removes its row and is refused with `image_unknown`, and the client
 * sends the PNG. No transaction is needed. A mark older than `DELETING_FRESH_MS` is a sweep that
 * died before its clear, and uploads ignore it.
 */

/** How long an image stays out of the sweep after it is put. */
const GRACE_MS = DAY_MS;

const IMAGES = "images";

export type OrphanOptions = {
  now: Date;
  /** At most this many blobs; the rest wait for the next sweep. */
  limit?: number;
};

type OrphanBlob = { orgId: string; key: string; size: number };

export type OrphanPlan = { orphans: OrphanBlob[] };

type OrphanResult = { blobsDeleted: number; bytesFreed: number };

/** The images the evidence of `orgId`'s flaky shots names: each shot's image and its re-captures. */
async function flakeImages(db: Db, orgId: string): Promise<Set<string>> {
  const rows = await db
    .select({ evidence: flakes.evidence })
    .from(flakes)
    .innerJoin(projects, eq(projects.id, flakes.projectId))
    .where(eq(projects.orgId, orgId));
  const keys = rows.flatMap((row) =>
    row.evidence.flatMap((e) => [e.imageKey, ...e.captures.map((c) => c.key)]),
  );
  return new Set(keys.filter((key) => key.startsWith(`${IMAGES}/`)));
}

/** The image keys of `orgId` that some `snapshots` row or flaky shot names, each column read once, distinct. */
async function namedImages(db: Db, orgId: string): Promise<Set<string>> {
  const named = await flakeImages(db, orgId);
  const columns = [snapshots.imageKey, snapshots.baselineKey, snapshots.mainBaselineKey];
  await inOrder(columns, async (column) => {
    const rows = await db
      .selectDistinct({ key: column })
      .from(snapshots)
      .innerJoin(builds, eq(builds.id, snapshots.buildId))
      .innerJoin(projects, eq(projects.id, builds.projectId))
      .where(and(eq(projects.orgId, orgId), isNotNull(column), like(column, `${IMAGES}/%`)));
    for (const row of rows) if (row.key) named.add(row.key);
    return true;
  });
  return named;
}

/** Which of `keys` (all `orgId`'s) a `snapshots` row names now, in any of the three columns, or a flaky shot does. */
async function stillNamed(db: Db, orgId: string, keys: string[]): Promise<Set<string>> {
  const named = await flakeImages(db, orgId);
  const columns = [snapshots.imageKey, snapshots.baselineKey, snapshots.mainBaselineKey];
  const reads = columns.flatMap((column) => chunk(keys, 0, 1).map((part) => ({ column, part })));
  await inOrder(reads, async ({ column, part }) => {
    const rows = await db
      .selectDistinct({ key: column })
      .from(snapshots)
      .where(inArray(column, part));
    for (const row of rows) if (row.key) named.add(row.key);
    return true;
  });
  return named;
}

/** Every org's images that no row names and that were put before the grace period. Changes nothing. */
export async function planOrphans(
  db: Db,
  storeFor: (orgId: string) => SweepBlobStore,
  { now, limit }: OrphanOptions,
): Promise<OrphanPlan> {
  const orphans: OrphanBlob[] = [];
  // A deleted org is the purge's (`org-delete.ts`), which takes its whole prefix: listing it here is wasted.
  const live = db.select({ id: orgs.id }).from(orgs).where(isNull(orgs.deletedAt));
  const orgIds = (await live.orderBy(orgs.id)).map((o) => o.id);
  await inOrder(orgIds, async (orgId) => {
    const listed = await storeFor(orgId).list(IMAGES);
    if (listed.length === 0) return true;
    const named = await namedImages(db, orgId);
    for (const blob of listed.toSorted((a, b) => Number(a.key > b.key) - Number(a.key < b.key))) {
      if (named.has(blob.key)) continue;
      // A store that does not say when a blob was put gives it no grace; R2 always says.
      if (blob.uploaded && now.getTime() - blob.uploaded.getTime() < GRACE_MS) continue;
      // The limit is reached: no org after this one is listed.
      if (orphans.length === limit) return false;
      orphans.push({ orgId, key: blob.key, size: blob.size });
    }
    return true;
  });
  return { orphans };
}

/** Seams for tests only: production passes none. */
export type ApplyHooks = {
  /** Runs after the keys are marked and before the rows are read again. */
  afterMark?: (orgId: string, keys: string[]) => Promise<void>;
  /** Runs after the rows are read again and before the delete. */
  afterReread?: (orgId: string, keys: string[]) => Promise<void>;
};

/**
 * Delete what `plan` lists, less any key a row has come to name since it was planned. Per org and
 * per chunk of keys: mark them, read the rows again, delete what is still unnamed, clear the marks.
 */
export async function applyOrphans(
  db: Db,
  storeFor: (orgId: string) => SweepBlobStore,
  plan: OrphanPlan,
  hooks: ApplyHooks = {},
): Promise<OrphanResult> {
  const result: OrphanResult = { blobsDeleted: 0, bytesFreed: 0 };
  const byOrg = new Map<string, OrphanBlob[]>();
  for (const orphan of plan.orphans)
    byOrg.set(orphan.orgId, [...(byOrg.get(orphan.orgId) ?? []), orphan]);
  await inOrder([...byOrg], async ([orgId, all]) => {
    // The org id is bound beside the keys when the marks are cleared.
    await inOrder(chunk(all, 1), async (blobs) => {
      const keys = blobs.map((b) => b.key);
      await markDeleting(db, orgId, keys, new Date());
      try {
        await hooks.afterMark?.(orgId, keys);
        const named = await stillNamed(db, orgId, keys);
        await hooks.afterReread?.(orgId, keys);
        const going = blobs.filter((b) => !named.has(b.key));
        await storeFor(orgId).deleteMany(going.map((b) => b.key));
        result.blobsDeleted += going.length;
        result.bytesFreed += going.reduce((sum, b) => sum + b.size, 0);
      } finally {
        await clearDeleting(db, orgId, keys);
      }
      return true;
    });
    return true;
  });
  return result;
}

/** Plan the orphan sweep and, unless `dryRun`, carry it out; a dry run lists and reads, nothing else. */
export async function sweepOrphans(
  db: Db,
  storeFor: (orgId: string) => SweepBlobStore,
  options: OrphanOptions & { dryRun: boolean },
): Promise<{ plan: OrphanPlan; result: OrphanResult | null }> {
  const plan = await planOrphans(db, storeFor, options);
  if (options.dryRun) return { plan, result: null };
  return { plan, result: await applyOrphans(db, storeFor, plan) };
}
