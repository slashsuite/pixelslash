import type { BaselineSnapshot } from "./baselines";

/* A shot that may be a baseline, and what its result and review say about it as one. */

export type Candidate = BaselineSnapshot & {
  branch: string;
  buildId: string;
  commitSha: string;
  createdAt: Date;
  buildStatus: string;
  diffStatus: string | null;
  reviewState: string;
  carriedFrom: string | null;
  baselineSnapshotId: string | null;
  reviewedBy: string | null;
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
 * Unchanged against another shot, with nothing to decide. The default branch accepts every shot by
 * itself (no reviewer), and each of those is a baseline as it is. A person's accept of a whole build
 * marks its unchanged shots too, though nobody was shown them.
 */
const standsOnAnother = (row: Candidate) =>
  row.diffStatus === "unchanged" &&
  row.carriedFrom === null &&
  (row.reviewState !== "accepted" || row.reviewedBy !== null);

/**
 * What a row is as a baseline: itself, or for a branch's unchanged shot the image it was measured
 * against, followed back to one that was accepted for itself. An unchanged shot can be within the
 * threshold of an undecided change too, so as the baseline it would pass that change unseen. An
 * accept made during a `ci` upload does not move the pick. A reject can, as it does for the previous
 * build: a rejected build feeds no baseline, and the CI job is run again.
 */
export function imageBehind(
  candidates: Candidate[],
): (row: Candidate | undefined) => Candidate | undefined {
  const byId = new Map<string, Candidate>();
  // A row-less shot goes by its base's id, and the base is the oldest to hold it.
  for (const row of candidates) {
    const held = byId.get(row.id);
    if (!held || row.createdAt < held.createdAt) byId.set(row.id, row);
  }
  return (row) => {
    let at = row;
    while (at && standsOnAnother(at)) {
      const next = at.baselineSnapshotId === null ? undefined : byId.get(at.baselineSnapshotId);
      // Out of reach, its own base, or an open change: the row itself is the best there is. Only an
      // older shot is followed, so the walk ends.
      if (!next || next.createdAt >= at.createdAt || openRow(next)) break;
      at = next;
    }
    return at;
  };
}
