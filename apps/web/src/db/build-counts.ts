import { count, inArray, isNotNull } from "drizzle-orm";
import {
  type SnapshotGroup,
  awaitsDecision,
  groupOf,
  reviewGroupOf,
  skippedFlaky,
} from "#/lib/snapshot-groups";
import { inChunks } from "./chunks";
import type { Db } from "./db";
import { buildShots } from "./schema-unchanged-shots";

export type BuildCounts = Record<SnapshotGroup, number> & {
  pending: number;
  accepted: number;
  rejected: number;
  /** Shots that wait for a decision (`awaitsDecision`): what the build page calls "to review". */
  toReview: number;
  /** Flaky shots their config skips (`skippedFlaky`, ob 1724): counted on a line of their own. */
  skippedFlaky: number;
  /**
   * Shots carried from main (PS-285): `unchanged` against the previous build, yet counted in
   * `changed` or `new` above because that is where a reviewer finds them. The API subtracts them.
   */
  carriedFromMain: { changed: number; new: number };
};

export const emptyCounts = (): BuildCounts => ({
  changed: 0,
  new: 0,
  removed: 0,
  unchanged: 0,
  rebaseline: 0,
  unmeasured: 0,
  pending: 0,
  accepted: 0,
  rejected: 0,
  toReview: 0,
  skippedFlaky: 0,
  carriedFromMain: { changed: 0, new: 0 },
});

/** Every plain number of `BuildCounts`, which `sumCounts` adds. */
const COUNTED = [
  "changed",
  "new",
  "removed",
  "unchanged",
  "rebaseline",
  "unmeasured",
  "pending",
  "accepted",
  "rejected",
  "toReview",
  "skippedFlaky",
] as const satisfies readonly Exclude<keyof BuildCounts, "carriedFromMain">[];

/** Several builds' counts added up, as one group of builds shows them. */
export function sumCounts(all: Iterable<BuildCounts>): BuildCounts {
  const total = emptyCounts();
  for (const counts of all) {
    for (const key of COUNTED) total[key] += counts[key];
    total.carriedFromMain.changed += counts.carriedFromMain.changed;
    total.carriedFromMain.new += counts.carriedFromMain.new;
  }
  return total;
}

/** The grouped columns of `countBuilds`: each is selected and grouped by. */
const statColumns = {
  buildId: buildShots.buildId,
  diffStatus: buildShots.diffStatus,
  mainDiffStatus: buildShots.mainDiffStatus,
  rebaselineNeeded: buildShots.rebaselineNeeded,
  reviewState: buildShots.reviewState,
  carried: isNotNull(buildShots.carriedFrom),
  stale: isNotNull(buildShots.staleOf),
  flaky: isNotNull(buildShots.flakeId),
  flakyPolicy: buildShots.flakyPolicy,
};

/** The against-main group (`changed` or `new`) a carried shot is filed under instead of its own, else null. */
function movedByCarry(
  carried: unknown,
  group: SnapshotGroup,
  own: SnapshotGroup,
): "changed" | "new" | null {
  if (!carried || group === own) return null;
  return group === "changed" || group === "new" ? group : null;
}

/**
 * The per-group counts of each build's shots, in one grouped read per part of the ids (a project
 * page counts every build of the project). A build with no shots is absent.
 */
export async function countBuilds(db: Db, buildIds: string[]): Promise<Map<string, BuildCounts>> {
  const counts = new Map<string, BuildCounts>();
  const stats = await inChunks(buildIds, 0, (part) =>
    db
      .select({ ...statColumns, n: count() })
      .from(buildShots)
      .where(inArray(buildShots.buildId, part))
      .groupBy(...Object.values(statColumns)),
  );
  for (const stat of stats) {
    const held = counts.get(stat.buildId) ?? emptyCounts();
    const row = {
      ...stat,
      carriedFrom: stat.carried ? "" : null,
      staleOf: stat.stale ? "" : null,
      flakeId: stat.flaky ? "" : null,
    };
    const group = reviewGroupOf(row);
    held[group] += stat.n;
    const moved = movedByCarry(stat.carried, group, groupOf(stat));
    if (moved) held.carriedFromMain[moved] += stat.n;
    held[stat.reviewState] += stat.n;
    if (awaitsDecision(row)) held.toReview += stat.n;
    if (skippedFlaky(row)) held.skippedFlaky += stat.n;
    counts.set(stat.buildId, held);
  }
  return counts;
}
