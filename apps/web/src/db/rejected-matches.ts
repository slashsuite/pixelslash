import { and, eq, gte, isNull, lt, lte, ne, or } from "drizzle-orm";
import { defaultBranchOf } from "./approved-earlier";
import { type PickFor, type PickOptions, type SnapshotKey, snapshotKeyOf } from "./baselines";
import type { Db } from "./db";
import { maskedMatch, matchColumns } from "./masked-match";
import { builds, snapshots } from "./schema";
import { shotKey } from "./unchanged-shots";

/**
 * This branch's rejected masked matches (`maskedMatch`) from `since` on: each was rejected for
 * something an older shot's ignore area hides, so that older shot would hide it again. None on the
 * default branch, whose own shots are all it has. With `decidedBy` (a `ci` project) a rejection since
 * then does not count yet, so the pick is the one `POST /baselines` gave.
 */
async function rejectedMatches(db: Db, build: PickFor, { decidedBy }: PickOptions, since: Date) {
  const rows = await db
    .select({ ...shotKey(snapshots), ...matchColumns(snapshots), createdAt: builds.createdAt })
    .from(snapshots)
    .innerJoin(builds, eq(builds.id, snapshots.buildId))
    .where(
      and(
        eq(builds.projectId, build.projectId),
        eq(builds.branch, build.branch),
        ne(builds.id, build.id),
        gte(builds.createdAt, since),
        lte(builds.createdAt, build.createdAt),
        eq(snapshots.reviewState, "rejected"),
        eq(snapshots.diffStatus, "unchanged"),
        decidedBy && or(isNull(snapshots.reviewedAt), lt(snapshots.reviewedAt, decidedBy)),
      ),
    );
  const masked = rows.filter(maskedMatch);
  if (masked.length === 0) return [];
  return (await defaultBranchOf(db, build.projectId)) === build.branch ? [] : masked;
}

type Placed = SnapshotKey & { branch: string; createdAt: Date };

/**
 * The candidates (in `nearestFirst`'s order) less this branch's shots of a key up to its newest
 * rejected masked match: what was rejected is then measured against main's shot, and shown.
 */
export async function pastRejectedMatches<T extends Placed>(
  db: Db,
  build: PickFor,
  options: PickOptions,
  candidates: T[],
): Promise<T[]> {
  // The branch's own shots come newest first, so the last is its oldest.
  const oldest = candidates.findLast((row) => row.branch === build.branch);
  if (!oldest) return candidates;
  const newest = new Map<string, Date>();
  for (const shot of await rejectedMatches(db, build, options, oldest.createdAt)) {
    const key = snapshotKeyOf(shot);
    const at = newest.get(key);
    if (!at || at < shot.createdAt) newest.set(key, shot.createdAt);
  }
  return candidates.filter((row) => {
    const at = row.branch === build.branch && newest.get(snapshotKeyOf(row));
    return !at || row.createdAt > at;
  });
}
