import { setTimeout } from "node:timers/promises";
import { expect, test } from "vitest";
import { selectBaselines, snapshotKeyOf } from "#/db/baselines";
import { context, onlyShot, sha, upload } from "./test-builds";
import { blocks, decide, onBranch, rightHalf, white } from "./test-masked";

/**
 * A rejected shot that only an earlier shot's ignore area made `unchanged` takes that earlier shot
 * out of its own branch's baselines, so the next build is measured against main and shows it.
 */

/** Main dropped its ignore area after the branch's first build, which passed with it. */
async function maskedFirst() {
  const ctx = await context();
  const area = { png: white, ignore: rightHalf };
  await upload(ctx, { branch: "main", commit: sha(1), shots: [area] });
  const newer = await upload(ctx, {
    branch: "main",
    commit: sha(2),
    ancestors: [sha(1)],
    shots: [{ png: white }],
  });
  const first = await upload(ctx, {
    branch: "feat/x",
    commit: sha(10),
    mergeBase: sha(1),
    shots: [area],
  });
  expect(first.status).toBe("passed");
  return { ctx, newer: await onlyShot(ctx, newer), first: await onlyShot(ctx, first) };
}

test("the next build shows the rejected block, and asks no more once it is accepted", async () => {
  const { ctx, newer } = await maskedFirst();
  const second = await onBranch(ctx, 11, { png: blocks(40) });
  expect((await onlyShot(ctx, second)).diffStatus).toBe("unchanged");
  await decide(ctx, second, "rejected");
  const third = await onBranch(ctx, 12, { png: blocks(10, 40) });
  const shot = await onlyShot(ctx, third);
  expect(shot).toMatchObject({ diffStatus: "changed", baselineSnapshotId: newer.id });
  // Both 6x6 blocks, not the left one alone.
  expect(shot.diffResult?.changedPixels).toBe(72);
  await decide(ctx, third, "accepted");
  const fourth = await onBranch(ctx, 13, { png: blocks(10, 40) });
  expect(fourth.status).toBe("passed");
  expect((await onlyShot(ctx, fourth)).baselineSnapshotId).toBe(shot.id);
});

test("a pending match leaves the branch's older shot as the baseline", async () => {
  const { ctx, first } = await maskedFirst();
  await onBranch(ctx, 11, { png: blocks(40) });
  const third = await onBranch(ctx, 12, { png: blocks(10, 40) });
  expect((await onlyShot(ctx, third)).baselineSnapshotId).toBe(first.id);
});

test("a rejected changed shot leaves the branch's older shot as the baseline", async () => {
  const { ctx, first } = await maskedFirst();
  const second = await onBranch(ctx, 11, { png: blocks(10) });
  expect((await onlyShot(ctx, second)).diffStatus).toBe("changed");
  await decide(ctx, second, "rejected");
  const third = await onBranch(ctx, 12, { png: blocks(10) });
  expect((await onlyShot(ctx, third)).baselineSnapshotId).toBe(first.id);
});

test("a rejection given after a ci build was opened does not move its pick", async () => {
  const { ctx, newer, first } = await maskedFirst();
  const second = await onBranch(ctx, 11, { png: blocks(40) });
  const third = await onBranch(ctx, 12, { png: blocks(10, 40) });
  await setTimeout(2);
  const opened = new Date();
  const pick = async (decidedBy: Date) => {
    const build = { ...third, id: "next", commitSha: sha(13), createdAt: decidedBy };
    const { byKey } = await selectBaselines(ctx.db, build, new Set(), { decidedBy });
    return byKey.get(snapshotKeyOf(first))?.accepted?.id;
  };
  expect(await pick(opened)).toBe(first.id);
  await decide(ctx, second, "rejected");
  expect(await pick(opened)).toBe(first.id);
  await setTimeout(2);
  expect(await pick(new Date())).toBe(newer.id);
});
