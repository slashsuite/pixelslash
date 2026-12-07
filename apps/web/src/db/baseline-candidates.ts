import type { BaselineSnapshot } from "./baselines";

/* A shot that may be a baseline, and what its result and review say about it as one. */

export type Candidate = BaselineSnapshot & {
  branch: string;
  /** The project's default branch; a subproject's is its parent's. */
  defaultBranch: string;
  buildId: string;
  commitSha: string;
  createdAt: Date;
  buildStatus: string;
  diffStatus: string | null;
  reviewState: string;
  carriedFrom: string | null;
  baselineSnapshotId: string | null;
  /** The main shot this one was measured against (ob 1723), and that result; both null when it was not. */
  mainBaselineKey: string | null;
  mainDiffStatus: string | null;
};

/** Accepted for a baseline from any build: the build passed, or this one shot was accepted. */
export const acceptedRow = (row: Candidate) =>
  row.buildStatus === "passed" || row.reviewState === "accepted";

/** A shot whose change nobody has decided yet: a baseline only for a shot unchanged against it. */
export const openRow = (row: Candidate) =>
  row.reviewState === "pending" && (row.diffStatus === "changed" || row.carriedFrom !== null);

/**
 * Unchanged against another shot, with nothing to decide. A person's accept of a whole build marks
 * such shots too, though nobody was shown them. The default branch accepts every shot by itself, so
 * each of its shots is a baseline as it is.
 */
const standsOnAnother = (row: Candidate) =>
  row.diffStatus === "unchanged" && row.carriedFrom === null && row.branch !== row.defaultBranch;

/**
 * What a row of `branch` is as a baseline: itself, or for an unchanged shot the image it was
 * measured against, followed back to one that was accepted for itself. An unchanged shot can be
 * within the threshold of an undecided change too, so as the baseline it would pass that change
 * unseen. The walk ends at the first row of another branch, which only says that the shot came from
 * there: the caller takes the shot it measures the branch against (`Baselines.main`), so one shot
 * never has two main images. An accept made during a `ci` upload does not move the pick. A reject
 * can, as it does for the previous build: a rejected build feeds no baseline, and the CI job is run
 * again.
 */
export function imageBehind(
  candidates: Candidate[],
  branch: string,
): (row: Candidate | undefined) => Candidate | undefined {
  const byId = new Map<string, Candidate>();
  // A row-less shot goes by its base's id, and the base is the oldest to hold it.
  for (const row of candidates) {
    const held = byId.get(row.id);
    if (!held || row.createdAt < held.createdAt) byId.set(row.id, row);
  }
  return (row) => {
    let at = row;
    while (at?.branch === branch && standsOnAnother(at)) {
      const next = at.baselineSnapshotId === null ? undefined : byId.get(at.baselineSnapshotId);
      if (next && next.branch !== branch) return next;
      // Out of reach, its own base, or an open change: the row itself is the best there is. Only an
      // older shot is followed, so the walk ends.
      if (!next || next.createdAt >= at.createdAt || openRow(next)) break;
      at = next;
    }
    return at;
  };
}
