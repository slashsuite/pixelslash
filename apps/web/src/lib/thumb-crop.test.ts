import { describe, expect, test } from "vitest";
import type { DiffResult } from "#/db/schema";
import { THUMB_RATIO, coversMostOfShot, thumbWindow, wholePageChange } from "./thumb-crop";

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

/** A result compared at 200x120 with change boxes `boxes`, each [x, y, w, h]. */
const result = (boxes: [number, number, number, number][], kind = "change"): DiffResult => ({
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
    kind: kind === "moved" ? "moved" : "change",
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

  test("a small change keeps its crop", () => {
    expect(wholePageChange({ diffStatus: "changed", diffResult: result([[90, 50, 20, 12]]) })).toBe(
      false,
    );
  });

  test("only a changed shot with a result: not a new or an unchanged one", () => {
    const big = result([[0, 0, 200, 110]]);
    expect(wholePageChange({ diffStatus: "new", diffResult: big })).toBe(false);
    expect(wholePageChange({ diffStatus: "unchanged", diffResult: big })).toBe(false);
    expect(wholePageChange({ diffStatus: "changed", diffResult: null })).toBe(false);
  });

  test("a change with no box to zoom on is not one", () => {
    expect(wholePageChange({ diffStatus: "changed", diffResult: result([]) })).toBe(false);
  });

  test("moved blocks alone are not the change", () => {
    expect(
      wholePageChange({ diffStatus: "changed", diffResult: result([[0, 0, 200, 110]], "moved") }),
    ).toBe(false);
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
