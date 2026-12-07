import { expect, test } from "vitest";
import { buildView } from "#/db/review";
import { summaryCounts } from "#/lib/summary-counts";
import { context, onlyShot, sha, upload } from "./test-builds";
import { RED, shot } from "./test-shots";

/** The smallest block the engine calls a change, and half of it: unchanged against both it and white. */
const change = shot({ blocks: [{ x: 8, y: 8, w: 2, h: 2, rgb: RED }] });
const between = shot({ blocks: [{ x: 8, y: 8, w: 2, h: 1, rgb: RED }] });

test("a shot within tolerance of an undecided change and of the accepted image still waits on the change", async () => {
  const ctx = await context();
  const white = shot();
  await upload(ctx, { branch: "main", commit: sha(1), shots: [{ png: white }] });
  // With nothing open, the accepted image alone passes it.
  const alone = { branch: "feat/y", commit: sha(9), mergeBase: sha(1), shots: [{ png: between }] };
  expect((await upload(ctx, alone)).status).toBe("passed");

  const onBranch = { branch: "feat/x", mergeBase: sha(1) };
  const first = await upload(ctx, { ...onBranch, commit: sha(2), shots: [{ png: change }] });
  expect(first.status).toBe("changes");
  const root = await onlyShot(ctx, first);
  expect(root).toMatchObject({ diffStatus: "changed", reviewState: "pending" });

  const second = await upload(ctx, { ...onBranch, commit: sha(3), shots: [{ png: between }] });
  expect(second.status).toBe("changes");
  expect(await onlyShot(ctx, second)).toMatchObject({
    diffStatus: "unchanged",
    reviewState: "pending",
    carriedFrom: root.id,
  });

  // The change is back: passing the shot in between would have let it through unseen.
  const third = await upload(ctx, { ...onBranch, commit: sha(4), shots: [{ png: change }] });
  expect(third.status).toBe("changes");
  expect(await onlyShot(ctx, third)).toMatchObject({
    reviewState: "pending",
    carriedFrom: root.id,
  });
});

test("a drift past the threshold over builds that passed waits, and no build's change is named for it", async () => {
  const ctx = await context();
  await upload(ctx, { branch: "main", commit: sha(1), shots: [{ png: shot() }] });
  const onBranch = { branch: "feat/x", mergeBase: sha(1) };
  const first = await upload(ctx, { ...onBranch, commit: sha(2), shots: [{ png: between }] });
  const second = await upload(ctx, { ...onBranch, commit: sha(3), shots: [{ png: between }] });
  expect([first.status, second.status]).toEqual(["passed", "passed"]);
  const third = await upload(ctx, { ...onBranch, commit: sha(4), shots: [{ png: change }] });
  expect(third.status).toBe("changes");
  const { snapshots } = await buildView(ctx.db, ctx.projectId, third.id);
  expect(snapshots).toMatchObject([
    { diffStatus: "unchanged", mainDiffStatus: "changed", carriedFromStatus: "unchanged" },
  ]);
  expect(summaryCounts(snapshots, null)).toContain("1 changed and 0 new against main only");
});
