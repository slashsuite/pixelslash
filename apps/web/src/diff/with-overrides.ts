import type { Db } from "#/db/db";
import { loadIgnoreBoxes } from "#/db/ignore-boxes";
import { loadOverrides, optionsKey } from "#/db/overrides";
import type { ResolvedDiff } from "#/db/schema";
import type { SnapshotWrites } from "#/db/snapshot-writes";
import type { SnapshotRow } from "./compare";

/** The options a stored result was measured with: the resolved set, or as uploaded before ob 1495. */
const measuredWith = (shot: SnapshotRow) => shot.resolvedDiff?.options ?? shot.diffOptions;

/** The review-UI ignore boxes' rects (ob 1499), in one spelling so two sets can be compared. */
const boxesKey = (resolved: ResolvedDiff | null) =>
  JSON.stringify((resolved?.ignore ?? []).map(({ x, y, width, height }) => [x, y, width, height]));

const UNMEASURED: Partial<SnapshotRow> = {
  diffStatus: null,
  rebaselineNeeded: false,
  mainBaselineKey: null,
  mainBaselineSnapshotId: null,
  mainDiffStatus: null,
};
/** A review given on a result the new options replace is decided again (`settleReviews` in a re-diff). */
const UNREVIEWED: Partial<SnapshotRow> = {
  reviewState: "pending",
  reviewedBy: null,
  reviewedAt: null,
};
const stood = (shot: SnapshotRow) => shot.diffStatus !== null || shot.rebaselineNeeded;

/**
 * Resolve each shot's options with the project's review-UI overrides (ob 1495), and its review-UI
 * ignore boxes (ob 1499), and store them with it, so the comparer measures with them and the page
 * can say where each came from. A shot whose options or boxes moved since it was measured (one set
 * or cleared) loses its result, against its baseline and against main, so it is measured again.
 * With `onBranch` (every branch but the default one) a rejected shot stays rejected.
 * The rows' writes are held in the run's `writes`, and go in the statement of the result that
 * follows each (`SnapshotWrites.hold`).
 */
export async function withOverrides(
  db: Db,
  writes: SnapshotWrites,
  { projectId, onBranch }: { projectId: string; onBranch: boolean },
  rows: SnapshotRow[],
): Promise<SnapshotRow[]> {
  const overrides = await loadOverrides(db, projectId);
  const boxes = await loadIgnoreBoxes(db, projectId);
  const out: SnapshotRow[] = [];
  for (const shot of rows) {
    const ignore = boxes.resolve(shot);
    const resolvedDiff: ResolvedDiff = {
      ...overrides.resolve(shot),
      ...(ignore.length > 0 ? { ignore } : {}),
    };
    const moved =
      optionsKey(resolvedDiff.options) !== optionsKey(measuredWith(shot)) ||
      boxesKey(resolvedDiff) !== boxesKey(shot.resolvedDiff);
    const reopens = stood(shot) && !(onBranch && shot.reviewState === "rejected");
    const cleared = moved ? { ...UNMEASURED, ...(reopens ? UNREVIEWED : {}) } : {};
    if (moved || JSON.stringify(resolvedDiff) !== JSON.stringify(shot.resolvedDiff))
      writes.hold(shot, { resolvedDiff, ...cleared });
    out.push({ ...shot, resolvedDiff, ...cleared });
  }
  return out;
}
