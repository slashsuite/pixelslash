import { describe, expect, test } from "vitest";
import type { DiffResult } from "#/db/schema";
import {
  THUMB_RATIO,
  coversMostOfShot,
  tallShotSize,
  thumbWindow,
  wholePageChange,
} from "./thumb-crop";

const shot = { width: 1000, height: 2000 };

describe("coversMostOfShot", () => {
  test("a change across the whole page covers most of it", () => {
    expect(coversMostOfShot([{ w: 1000, h: 2000, kind: "change" }], shot)).toBe(true);
  });

  test("a small region keeps its zoomed highlight", () => {
    expect(coversMostOfShot([{ w: 200, h: 100, kind: "change" }], shot)).toBe(false);
  });

  test("two strips at opposite ends of a page do not, though their crop spans it", () => {
    const strips = [
      { w: 1000, h: 60, kind: "change" },
      { w: 1000, h: 60, kind: "change" },
    ];
    expect(coversMostOfShot(strips, shot)).toBe(false);
  });

  test("noise and shift boxes are not the change", () => {
    expect(coversMostOfShot([{ w: 1000, h: 2000, kind: "noise" }], shot)).toBe(false);
  });
});

/** A result compared at 200x120 with change boxes, each [x, y, w, h]. */
const result = (boxes: [number, number, number, number][]): DiffResult => ({
  changedPixels: boxes.reduce((sum, [, , w, h]) => sum + w * h, 0),
  antialiasedPixels: 0,
  ignoredPixels: 0,
  ignored: [],
  specks: { count: 0, pixels: 0 },
  regions: boxes.map(([x, y, w, h]) => ({
    x,
    y,
    w,
    h,
    changedPixels: w * h,
    antialiasedPixels: 0,
    kind: "change",
  })),
  width: 200,
  height: 120,
  mainWidth: 200,
  mainHeight: 120,
  branchWidth: 200,
  branchHeight: 120,
  sizeChanged: false,
});

describe("wholePageChange", () => {
  test("a changed shot whose change covers most of it", () => {
    expect(wholePageChange({ diffStatus: "changed", diffResult: result([[0, 0, 200, 110]]) })).toBe(
      true,
    );
  });

  test("only a changed shot with a result: not a new or an unchanged one", () => {
    const big = result([[0, 0, 200, 110]]);
    expect(wholePageChange({ diffStatus: "new", diffResult: big })).toBe(false);
    expect(wholePageChange({ diffStatus: "unchanged", diffResult: big })).toBe(false);
    expect(wholePageChange({ diffStatus: "changed", diffResult: null })).toBe(false);
  });
});

describe("thumbWindow", () => {
  const pageHeight = 5000;

  test("a thin wide change on a tall page grows to 16:10, centred on the change", () => {
    const view = thumbWindow({ x: 0, y: 2000, w: 1300, h: 40 }, pageHeight);
    expect(view.w / view.h).toBeCloseTo(THUMB_RATIO, 5);
    expect(view.x).toBe(0);
    expect(view.y + view.h / 2).toBeCloseTo(2020, 5);
  });

  test("the grown window stays inside the shot at the top and the bottom", () => {
    expect(thumbWindow({ x: 0, y: 0, w: 1300, h: 40 }, pageHeight).y).toBe(0);
    const bottom = thumbWindow({ x: 0, y: 4960, w: 1300, h: 40 }, pageHeight);
    expect(bottom.y + bottom.h).toBe(pageHeight);
    expect(bottom.w / bottom.h).toBeCloseTo(THUMB_RATIO, 5);
  });

  test("a crop that is not wider than 16:10 is left as it is", () => {
    const crop = { x: 600, y: 100, w: 40, h: 400 };
    expect(thumbWindow(crop, pageHeight)).toEqual(crop);
  });

  test("a shot too short to grow into keeps what it has", () => {
    expect(thumbWindow({ x: 0, y: 0, w: 1000, h: 100 }, 200)).toEqual({
      x: 0,
      y: 0,
      w: 1000,
      h: 200,
    });
  });
});

const measuredAt = (branchWidth: number, branchHeight: number): DiffResult => ({
  ...result([]),
  branchWidth,
  branchHeight,
});

describe("tallShotSize", () => {
  test("a shot over twice as tall as it is wide is tall, by its stored size", () => {
    const size = { width: 1280, height: 8000 };
    expect(tallShotSize({ imageSize: size, diffResult: null })).toEqual(size);
  });

  test("the stored size wins over the measured one", () => {
    const both = { imageSize: { width: 400, height: 600 }, diffResult: measuredAt(400, 1600) };
    expect(tallShotSize(both)).toBeNull();
  });

  test("an older row with no stored size falls back to the measured branch size", () => {
    expect(tallShotSize({ imageSize: null, diffResult: measuredAt(400, 1600) })).toEqual({
      width: 400,
      height: 1600,
    });
  });

  test("with neither size, nothing is called tall", () => {
    expect(tallShotSize({ imageSize: null, diffResult: null })).toBeNull();
  });

  test("exactly twice as tall is not tall; a square or wide shot never is", () => {
    expect(tallShotSize({ imageSize: { width: 500, height: 1000 }, diffResult: null })).toBeNull();
    expect(tallShotSize({ imageSize: { width: 500, height: 500 }, diffResult: null })).toBeNull();
    expect(tallShotSize({ imageSize: { width: 1280, height: 720 }, diffResult: null })).toBeNull();
  });
});
