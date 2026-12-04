import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { chunk } from "./chunks";
import type { Db } from "./db";
import { heldImages } from "./held-images";
import type { PartTimer } from "#/server/server-timing";
import type { BlobStore } from "#/storage/blobs";
import { projects, snapshots } from "./schema";
import { imageDeletes } from "./schema-image-deletes";

/**
 * The orphan sweep marks the images it is about to delete (`image_deletes`); an upload that names a
 * stored image without putting it checks for the mark after it has written its row. See
 * `src/db/orphans.ts` for why that ordering is enough.
 */

/** How long an upload holding the bytes waits for a sweep to clear its mark before it puts them anyway. */
export const SWEEP_WAIT_MS = 10_000;

const POLL_MS = 200;

/**
 * Seams between an upload's row write and its read of the marks, and its clock and sleep. Tests
 * only: production passes none and gets the no-op hook, `Date.now` and a real timer.
 */
export type UploadHooks = {
  /** Runs after the row is written and before the marks are read. */
  afterRow?: (() => Promise<void>) | undefined;
  /** Runs after a PUT's checks and before it writes its row. */
  beforeRow?: (() => Promise<void>) | undefined;
  /** Runs after a PUT has written its row and before it drops the entry under its key. */
  beforeDrop?: (() => Promise<void>) | undefined;
  /** Runs after a batch of held shots has decided its entries and before it writes them. */
  beforeEntries?: (() => Promise<void>) | undefined;
  now?: (() => number) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
};

/** What an upload is given: the database, the org's blobs, and its timer and hooks when it has them. */
export type UploadDeps = {
  db: Db;
  blobs: BlobStore;
  timer?: PartTimer | undefined;
  hooks?: UploadHooks | undefined;
};

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Called by an upload that wrote a row naming `imageKey` without putting the image (it found the
 * blob stored). True when a sweep has marked that image: the row may now name a deleted blob.
 */
async function markedAfterRow(
  db: Db,
  projectId: string,
  keys: readonly string[],
  hooks: UploadHooks = {},
): Promise<Set<string>> {
  await hooks.afterRow?.();
  return deletingOf(db, projectId, keys, (hooks.now ?? Date.now)());
}

/**
 * Wait for a sweep's mark on `imageKey` to go (polling, at most `SWEEP_WAIT_MS`), so the put that
 * follows lands after the sweep's delete, not before it.
 */
async function waitForSweep(
  db: Db,
  projectId: string,
  imageKey: string,
  hooks: UploadHooks = {},
): Promise<void> {
  const sleep = hooks.sleep ?? realSleep;
  const now = hooks.now ?? Date.now;
  /** One poll, `waited` ms in: sleep, then stop once the mark is gone or the wait is spent. */
  const poll = async (waited: number): Promise<void> => {
    if (waited >= SWEEP_WAIT_MS) return;
    await sleep(POLL_MS);
    if (!(await deletingOf(db, projectId, [imageKey], now())).has(imageKey)) return;
    await poll(waited + POLL_MS);
  };
  await poll(0);
}

/** A mark older than this is a sweep that died between its mark and its clear: uploads ignore it. */
const DELETING_FRESH_MS = 60 * 60 * 1000;

/** Mark `keys` of `orgId` as about to be deleted; a mark left by an older sweep is moved to `at`. */
export async function markDeleting(db: Db, orgId: string, keys: string[], at: Date): Promise<void> {
  await inOrder(chunk(keys, 0, 3), async (part) => {
    await db
      .insert(imageDeletes)
      .values(part.map((key) => ({ orgId, key, at })))
      .onConflictDoUpdate({
        target: [imageDeletes.orgId, imageDeletes.key],
        set: { at: sql.raw(`excluded."at"`) },
      });
    return true;
  });
}

/** Remove the marks on `keys` of `orgId`, deleted or kept. */
export async function clearDeleting(db: Db, orgId: string, keys: string[]): Promise<void> {
  await inOrder(chunk(keys, 1), async (part) => {
    await db
      .delete(imageDeletes)
      .where(and(eq(imageDeletes.orgId, orgId), inArray(imageDeletes.key, part)));
    return true;
  });
}

/** Which of `keys`, in the org of `projectId`, a sweep has marked within `DELETING_FRESH_MS` of `now`. */
async function deletingOf(
  db: Db,
  projectId: string,
  keys: readonly string[],
  now: number,
): Promise<Set<string>> {
  const found = new Set<string>();
  // The project and the cut-off are bound beside the keys.
  await inOrder(chunk(keys, 2), async (part) => {
    const rows = await db
      .select({ key: imageDeletes.key })
      .from(imageDeletes)
      .innerJoin(projects, eq(projects.orgId, imageDeletes.orgId))
      .where(
        and(
          eq(projects.id, projectId),
          inArray(imageDeletes.key, part),
          gt(imageDeletes.at, new Date(now - DELETING_FRESH_MS)),
        ),
      );
    for (const row of rows) found.add(row.key);
    return true;
  });
  return found;
}

/**
 * Of images that rows just written by hash name, the keys a sweep may have deleted: marked now, or
 * no longer named by a finished build. The second is a sweep that marked, deleted and cleared
 * between the upload's lookup and its row: a finished build still naming the image after the mark
 * read was named through the sweep's re-read, so its image was kept.
 */
export async function refusedByHash(
  db: Db,
  projectId: string,
  images: { imageKey: string; sha256: string }[],
  hooks: UploadHooks = {},
): Promise<Set<string>> {
  const marked = await markedAfterRow(
    db,
    projectId,
    images.map((i) => i.imageKey),
    hooks,
  );
  const held = await heldImages(db, projectId, [...new Set(images.map((i) => i.sha256))]);
  const gone = images.filter((i) => marked.has(i.imageKey) || !held.has(i.sha256));
  return new Set(gone.map((i) => i.imageKey));
}

/**
 * How an upload's row came to name an image it did not put: by its hash, or with its bytes that the
 * org already held. Either can race the orphan sweep; `null` when the upload put the image.
 */
export type Reused = { sha256: string } | { bytes: ArrayBuffer } | null;

/**
 * After an upload's row naming `imageKey` is written: has the orphan sweep deleted, or is it about to
 * delete, that image? A shot sent by hash then removes its row and answers true (the caller throws
 * `ImageUnknownError`, so the client sends the PNG). A shot sent with its bytes puts them again and
 * answers false: after the sweep's mark goes, or when there was none and the blob is gone (a whole
 * sweep ran between its `has` and its row).
 */
export async function reuseRefused(
  { db, blobs, hooks }: UploadDeps,
  projectId: string,
  { rowId, imageKey, reused }: { rowId: string; imageKey: string; reused: Reused },
): Promise<boolean> {
  if (!reused) return false;
  if ("sha256" in reused) {
    const image = { imageKey, sha256: reused.sha256 };
    if (!(await refusedByHash(db, projectId, [image], hooks)).has(imageKey)) return false;
    await db.delete(snapshots).where(eq(snapshots.id, rowId));
    return true;
  }
  if ((await markedAfterRow(db, projectId, [imageKey], hooks)).has(imageKey))
    await waitForSweep(db, projectId, imageKey, hooks);
  else if (await blobs.has(imageKey)) return false;
  await blobs.put(imageKey, reused.bytes, "image/png");
  return false;
}
