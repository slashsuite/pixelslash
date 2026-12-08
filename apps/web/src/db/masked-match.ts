import { clipRects } from "@slashsuite/pixelslash-engine/ignore-mask";
import type { IgnoreRect, snapshots } from "./schema";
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
 * How far past one of the shot's own areas, in image px on every side, a skipped area still counts as
 * the shot's own: an area around a clock moves and changes width with its digits.
 */
const OWN_AREA_MARGIN = 16;

/** Whether `area` lies inside `own` grown by the margin. */
const covers = (own: IgnoreRect, area: IgnoreRect) =>
  area.x >= own.x - OWN_AREA_MARGIN &&
  area.y >= own.y - OWN_AREA_MARGIN &&
  area.x + area.width <= own.x + own.width + OWN_AREA_MARGIN &&
  area.y + area.height <= own.y + own.height + OWN_AREA_MARGIN;

/**
 * Whether one of `areas` (clipped) is not covered by what a shot declares itself. The declared areas
 * are clipped as the diff clips them, and one covers a little past its edges (`OWN_AREA_MARGIN`). One
 * with no width or height covers nothing, though it clips to a pixel when it sits between two.
 */
export function passesOwnAreas(
  areas: IgnoreRect[],
  declared: IgnoreRect[],
  { width, height }: { width: number; height: number },
): boolean {
  const sized = declared.filter((rect) => rect.width > 0 && rect.height > 0);
  const own = clipRects(sized, width, height);
  return areas.some((area) => !own.some((rect) => covers(rect, area)));
}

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
