import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { expect, test } from "vitest";
import { onlyShot } from "./test-builds";
import { blocks, decide, everywhere, onBranch, onMain } from "./test-masked";

/**
 * An ignore area that moves or changes size a little between builds is still the shot's own, so a
 * branch with an accepted change outside it is not asked again; one that reached further is not.
 */

/** The shot's own area; every build also holds a change at x 55, accepted on the first. */
const own = { x: 24, y: 20, width: 8, height: 8 };
type Area = typeof own;

/** The status of a build that declares `second`, after an accepted one that declared `first`. */
async function after(first: Area, second: Area, digits = 24) {
  const { ctx } = await onMain();
  const accepted = await onBranch(ctx, 10, { png: blocks(55, digits), ignore: [first] });
  expect(accepted.status).toBe("changes");
  await decide(ctx, accepted, "accepted");
  const next = await onBranch(ctx, 11, { png: blocks(55, 26), ignore: [second] });
  expect(await onlyShot(ctx, next)).toMatchObject({
    diffStatus: "unchanged",
    mainDiffStatus: "changed",
  });
  return next.status;
}

test("an area that shifts 1px per build asks once over five builds", async () => {
  const { ctx } = await onMain();
  const moved = (n: number) =>
    onBranch(ctx, 10 + n, { png: blocks(55, 25 + n), ignore: [{ ...own, x: 24 + n }] });
  const first = await moved(0);
  expect(first.status).toBe("changes");
  await decide(ctx, first, "accepted");
  const later: string[] = [];
  await inOrder([1, 2, 3, 4], async (n) => {
    later.push((await moved(n)).status);
    return true;
  });
  expect(later).toEqual(["passed", "passed", "passed", "passed"]);
});

test("an area 16px narrower than the last one is not asked again", async () => {
  // The old digits at x 42 lie outside the new area.
  expect(await after({ ...own, width: 24 }, own, 42)).toBe("passed");
});

test.each([
  { edge: "left", area: { ...own, x: 7, width: 25 } },
  { edge: "top", area: { ...own, y: 3, height: 25 } },
  { edge: "right", area: { ...own, width: 25 } },
  { edge: "bottom", area: { ...own, height: 25 } },
])("an area that reached 17px past the $edge edge waits", async ({ area }) => {
  expect(await after(area, own)).toBe("changes");
});

test("a small area of the shot's own does not cover a full-page one", async () => {
  const { ctx } = await onMain();
  const first = await onBranch(ctx, 10, { png: blocks(10), ignore: everywhere });
  await decide(ctx, first, "accepted");
  const second = await onBranch(ctx, 11, { png: blocks(40), ignore: [own] });
  expect((await onlyShot(ctx, second)).diffStatus).toBe("unchanged");
  expect(second.status).toBe("changes");
});

test("an area with no size covers nothing", async () => {
  // Between two pixels, so it clips to one pixel and not to nothing.
  const empty = { x: 28.5, y: 24.5, width: 0, height: 0 };
  expect(await after(own, empty)).toBe("changes");
});
