import { passesOwnAreas } from "@slashsuite/pixelslash-engine/masked-match";
import type { snapshots } from "./schema";
import type { ShotSource } from "./schema-unchanged-shots";

type Shot = Pick<
  typeof snapshots.$inferSelect,
  "diffStatus" | "diffResult" | "imageKey" | "baselineKey" | "ignore" | "resolvedDiff"
>;

/** What `maskedMatch` reads, from a row or the view, to spread into a select. */
export const matchColumns = (t: ShotSource) => ({
  diffStatus: t.diffStatus,
  diffResult: t.diffResult,
  imageKey: t.imageKey,
  baselineKey: t.baselineKey,
  ignore: t.ignore,
  resolvedDiff: t.resolvedDiff,
});

/**
 * Whether a shot is `unchanged` against its baseline with the help of an ignore area it does not
 * declare itself: the diff skips both shots' areas, so the baseline's may hide a real difference.
 * Such a match is no proof of the same pixels, so it passes no decision on. The shot's own areas are
 * those uploaded and the boxes drawn on the test (`passesOwnAreas`). The same bytes are settled with no
 * area skipped, and one image key is the same bytes.
 */
export function maskedMatch(shot: Shot): boolean {
  if (shot.diffStatus !== "unchanged" || !shot.diffResult) return false;
  if (shot.imageKey === shot.baselineKey) return false;
  const declared = [...shot.ignore, ...(shot.resolvedDiff?.ignore ?? [])];
  return passesOwnAreas(shot.diffResult.ignored, declared, shot.diffResult);
}

/**
 * What a shot `unchanged` against its pick carries: the pick's undecided change (`carry`), or its own
 * difference when the match is masked, so a decision on that change does not decide this shot.
 */
export const carryOf = (shot: Shot & { id: string }, carry: string | null): string | null =>
  carry !== null && maskedMatch(shot) ? shot.id : carry;

/** `carryOf` for a match just measured, whose result is not on the shot's row yet. */
export const carryOfMatch = (
  shot: Shot & { id: string },
  diffResult: Shot["diffResult"],
  baseline: { shot: { imageKey: string }; carry: string | null },
): string | null =>
  carryOf(
    { ...shot, diffStatus: "unchanged", diffResult, baselineKey: baseline.shot.imageKey },
    baseline.carry,
  );
