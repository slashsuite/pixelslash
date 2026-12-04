import { describe, expect, test } from "vitest";
import { DiffCeilingError, leftAtCeiling } from "./budget";

/** A finalise that finds a build another run stopped at the ceiling answers with this count. */
describe("the shots a ceiling left, read back from the build's stored error", () => {
  test("is the count the ceiling's message names, and 0 for any other error", () => {
    expect(leftAtCeiling(new DiffCeilingError(2, 5, 0, 0).message)).toBe(3);
    expect(leftAtCeiling("this project diffs in CI and 1 of 5 shots (4 left)")).toBe(0);
    expect(leftAtCeiling(null)).toBe(0);
  });
});
