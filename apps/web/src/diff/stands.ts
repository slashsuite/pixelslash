import type { Baseline } from "#/db/baselines";
import { carryOf } from "#/db/masked-match";
import type { SnapshotRow } from "./compare";
import type { OpenCarries } from "./open-carries";

/**
 * Whether a shot's stored result still stands. It does when it was measured (a status, or a
 * re-baseline that measured nothing) against the baseline shot that would be picked now (the shot,
 * not its image key: one image is many shots' key, and they may differ in environment), carrying the
 * change that would be carried now. The baseline is chosen from other builds' shots, and one can
 * be accepted or decided between two runs; a shot measured against another baseline is measured
 * again, so a resumed build ends with the verdict a single run would have given. A shot's own
 * image, options and ignore areas cannot change: the build is closed to uploads once finalised. A
 * review-UI override can (ob 1495), and `withOverrides` clears a result it moved before this runs.
 */
export function stands(
  shot: SnapshotRow,
  baseline: Baseline | undefined,
  carries: OpenCarries,
): boolean {
  if (carries.stands(shot, baseline)) return true;
  if (shot.diffStatus === null && !shot.rebaselineNeeded) return false;
  if (shot.baselineSnapshotId === (baseline?.shot.id ?? null))
    return shot.carriedFrom === carryOf(shot, baseline?.carry ?? null);
  return measuredPastCarry(shot, baseline);
}

/** Measured against the accepted shot because it differed from an undecided one (`diffOne`). */
function measuredPastCarry(shot: SnapshotRow, baseline: Baseline | undefined): boolean {
  if (!baseline?.carry || shot.carriedFrom !== null) return false;
  return shot.baselineSnapshotId === (baseline.accepted?.id ?? null);
}
