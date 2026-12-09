import type { IgnoreRect } from "./diff.ts";
import { clipRects } from "./ignore-mask.ts";

/**
 * The pure halves of a masked match and of main's shot for a shot, shared by the server (`mainFor`,
 * `maskedMatch`) and the CLI of a project that diffs in CI, so both make the same choice.
 */

type Rect = IgnoreRect;
type Size = { width: number; height: number };

/**
 * How far past one of the shot's own areas, in image px on every side, a skipped area still counts as
 * the shot's own: an area around a clock moves and changes width with its digits.
 */
export const OWN_AREA_MARGIN = 16;

/** Whether `area` lies inside `own` grown by the margin. */
export const covers = (own: Rect, area: Rect) =>
  area.x >= own.x - OWN_AREA_MARGIN &&
  area.y >= own.y - OWN_AREA_MARGIN &&
  area.x + area.width <= own.x + own.width + OWN_AREA_MARGIN &&
  area.y + area.height <= own.y + own.height + OWN_AREA_MARGIN;

/**
 * Whether one of `areas` (clipped) is not covered by what a shot declares itself. The declared areas
 * are clipped as the diff clips them, and one covers a little past its edges (`OWN_AREA_MARGIN`). One
 * with no width or height covers nothing, though it clips to a pixel when it sits between two.
 */
export function passesOwnAreas(areas: Rect[], declared: Rect[], { width, height }: Size): boolean {
  const sized = declared.filter((rect) => rect.width > 0 && rect.height > 0);
  const own = clipRects(sized, width, height);
  return areas.some((area) => !own.some((rect) => covers(rect, area)));
}

/**
 * What the choice of main's shot reads of a shot: its declared areas, and its bytes by image key (the
 * server's, absent in the CLI) or by sha256 and size, null when not known.
 */
export type AreaShot = {
  ignore: Rect[];
  imageKey?: string;
  imageSha256: string | null;
  imageSize: Size | null;
};

/** The same bytes: one image key, or one known sha256. */
export const sameBytes = (a: AreaShot, b: AreaShot) =>
  (a.imageKey !== undefined && a.imageKey === b.imageKey) ||
  (a.imageSha256 !== null && a.imageSha256 === b.imageSha256);

/** Whether `main` declares an area, inside both images, that `shot` does not. An unknown size clips nothing. */
export function declaresMore(main: AreaShot, shot: AreaShot): boolean {
  const [a, b] = [main.imageSize, shot.imageSize];
  const overlap =
    a && b
      ? { width: Math.min(a.width, b.width), height: Math.min(a.height, b.height) }
      : { width: Infinity, height: Infinity };
  return passesOwnAreas(
    clipRects(main.ignore, overlap.width, overlap.height),
    shot.ignore,
    overlap,
  );
}

/**
 * Main's shot for a shot, from the two candidates: `pick`, main's pick for the key, unless `behind` is
 * given (the pick is another branch's and declares an area) and the pick's area could hide a
 * difference the shot does not ignore itself. Then it is `behind.shot`, the default branch's shot,
 * undefined (`new` against main) when that holds none.
 */
export function chooseMain<T extends AreaShot>(
  pick: T | undefined,
  behind: { shot: T | undefined } | undefined,
  shot: AreaShot,
): T | undefined {
  if (!pick || !behind || sameBytes(pick, shot) || !declaresMore(pick, shot)) return pick;
  return behind.shot;
}
