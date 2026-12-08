import { type SQL, and, eq, isNull, lt, ne, or } from "drizzle-orm";
import { type DiffStatus, type FlakyPolicy, snapshots } from "./schema";
import type { ShotSource } from "./schema-unchanged-shots";

/**
 * The one place that decides a `snapshots` row is a removed marker (ob 1558): a row the diff
 * wrote for a shot the baseline build had and this one does not. It names the baseline build's
 * blob without owning it (see `snapshots`), so it is never a delivery, a bill, a baseline or an
 * image of its own build. Every query that counts, bills or picks a baseline goes through these.
 */
export function isMarker(row: { diffStatus: DiffStatus | null }): boolean {
  return row.diffStatus === "removed";
}

/** Every row that is not a marker: a shot the build holds. A re-baseline row has no status yet. */
export function heldShot(t: ShotSource = snapshots): SQL | undefined {
  return or(isNull(t.diffStatus), ne(t.diffStatus, "removed"));
}

/**
 * Every row that is not a skipped flaky shot left undecided (ob 1724): a `skip` shot never becomes
 * a baseline while its build passes around it. One a reviewer accepted anyway is a baseline. With
 * `decidedBy` (a `ci` pick's cutoff) an accept since then does not count yet.
 */
export function notSkippedFlaky(t: ShotSource = snapshots, decidedBy?: Date): SQL | undefined {
  const inTime = decidedBy && or(isNull(t.reviewedAt), lt(t.reviewedAt, decidedBy));
  return or(
    isNull(t.flakeId),
    isNull(t.flakyPolicy),
    ne(t.flakyPolicy, "skip"),
    and(eq(t.reviewState, "accepted"), inTime),
  );
}

/** A flaky shot its config skips, decided or not. */
export const skipsFlaky = (row: { flakeId: string | null; flakyPolicy: FlakyPolicy | null }) =>
  row.flakeId !== null && row.flakyPolicy === "skip";
