import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, isNull } from "drizzle-orm";
import { type Baselines, type PickOptions, selectBaselines, snapshotKeyOf } from "#/db/baselines";
import type { Build } from "#/db/builds";
import type { Db } from "#/db/db";
import { type HoldShot, entryKeyed, heldBase, holdOf, holdsFor } from "#/db/held-entries";
import { heldShot } from "#/db/markers";
import { snapshots } from "#/db/schema";
import { buildShots, unchangedShots } from "#/db/schema-unchanged-shots";
import { WRITES_PER_BATCH } from "#/db/snapshot-writes";
import { rowOfEntry } from "#/db/unchanged-shots";
import type { SnapshotRow } from "./compare";

/**
 * A build's `unchanged_shots` entries at its finalise. An entry was written against the pick its
 * upload saw; a pick can move before the finalise (a build accepted or decided meanwhile), so each
 * is read against the pick of now, as a row's result is (`stands`).
 */

type Entry = HoldShot & { id: string; baselineSnapshotId: string | null };

/** The build's entries, read as the rows they stand for. */
async function entriesOf(db: Db, buildId: string): Promise<Entry[]> {
  return db
    .select()
    .from(buildShots)
    .where(and(eq(buildShots.buildId, buildId), isNull(buildShots.seq)));
}

/**
 * Each entry against the pick of now: the same pick writes nothing; a moved pick it is still held
 * against (`heldBase`) is one update; anything else turns it into a row (`rowOfEntry`), which the
 * run then measures like any other. The writes go out a batch at a time, not a round trip each.
 * Returns whether any entry became a row.
 */
async function reconcile(
  db: Db,
  build: Build,
  { rows, entries, baselines }: { rows: SnapshotRow[]; entries: Entry[]; baselines: Baselines },
): Promise<boolean> {
  if (entries.length === 0) return false;
  const holds = await holdsFor(db, build);
  const keys = new Set(entries.map(snapshotKeyOf));
  const ownRows = rows.map(snapshotKeyOf);
  const hold =
    holds &&
    (await holdOf(db, build, { baselines, onBranch: holds.onBranch, ci: holds.ci, keys, ownRows }));
  let rowed = false;
  const writes: BatchItem<"sqlite">[] = [];
  for (const entry of entries) {
    const base = hold ? heldBase(entry, hold) : null;
    if (base === entry.baselineSnapshotId) continue;
    if (base) {
      const main = holds?.onBranch ? { mainBaselineSnapshotId: base } : {};
      writes.push(
        db
          .update(unchangedShots)
          .set({ baselineSnapshotId: base, ...main })
          .where(entryKeyed(build.id, entry)),
      );
    } else {
      const { copy, drop } = rowOfEntry(db, entry.id);
      writes.push(copy, drop);
      rowed = true;
    }
  }
  await inBatches(db, writes);
  return rowed;
}

async function inBatches(db: Db, writes: BatchItem<"sqlite">[]): Promise<void> {
  const batches: BatchItem<"sqlite">[][] = [];
  for (let i = 0; i < writes.length; i += WRITES_PER_BATCH)
    batches.push(writes.slice(i, i + WRITES_PER_BATCH));
  await inOrder(batches, async ([first, ...rest]) => {
    if (first) await db.batch([first, ...rest]);
    return true;
  });
}

/**
 * What a run measures: the build's rows, and the picks for every shot it holds, entries included,
 * so an entry's key is never taken for a removed shot. The entries are reconciled with those picks
 * first, and an entry that became a row is among the rows returned.
 */
export async function shotsToMeasure(
  db: Db,
  build: Build,
  options: PickOptions,
): Promise<{ rows: SnapshotRow[]; baselines: Baselines }> {
  // Not a removed marker that outlived `clearMarkers`: its shot is still removed.
  const read = () =>
    db
      .select()
      .from(snapshots)
      .where(and(eq(snapshots.buildId, build.id), heldShot()));
  const rows = await read();
  const entries = await entriesOf(db, build.id);
  const keys = new Set([...rows, ...entries].map(snapshotKeyOf));
  const baselines = await selectBaselines(db, build, keys, options);
  const rowed = await reconcile(db, build, { rows, entries, baselines });
  return { rows: rowed ? await read() : rows, baselines };
}
