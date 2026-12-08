import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import type { Build } from "#/db/builds";
import { sweepRetention } from "#/db/retention";
import { decideShot } from "#/db/review";
import { builds } from "#/db/schema";
import { DAY_MS } from "#/lib/retention";
import { orgSweepBlobs } from "#/storage/blobs";
import { type Ctx, onlyShot, sha, upload } from "./test-builds";
import { blocks, decide, everywhere, now, onBranch, onMain, rightHalf, white } from "./test-masked";

/**
 * Rejecting a masked match also rejects the undecided shots behind it on its branch: the older shot's
 * ignore area would hide the rejected part from any branch that picks it. Main holds the page twice,
 * the older shot with an ignore area over all of it and the newer with none.
 */

/** The branch's first build, on main's older commit with its area: a stored shot that passed. */
async function firstBuild() {
  const { ctx } = await onMain();
  const first = await upload(ctx, {
    branch: "feat/x",
    commit: sha(10),
    mergeBase: sha(1),
    shots: [{ png: white, ignore: everywhere }],
  });
  expect(first.status).toBe("passed");
  return { ctx, first };
}

/** That build, then one whose block only its area hides. */
async function hidden() {
  const { ctx, first } = await firstBuild();
  const second = await onBranch(ctx, 11, { png: blocks(10) });
  expect((await onlyShot(ctx, second)).diffStatus).toBe("unchanged");
  expect(second.status).toBe("changes");
  return { ctx, first, second };
}

/** A branch at `commit`, stacked on `mergeBase`, with the block. */
const stacked = (ctx: Ctx, branch: string, commit: number, mergeBase: number) =>
  upload(ctx, {
    branch,
    commit: sha(commit),
    mergeBase: sha(mergeBase),
    ancestors: [12, 11, 10, 2, 1].filter((n) => n < mergeBase).map(sha),
    shots: [{ png: blocks(10) }],
  });

const stateOf = async (ctx: Ctx, build: Build) => (await onlyShot(ctx, build)).reviewState;

describe("a branch stacked on the parent shows the rejected block", () => {
  test("when the parent took it back in a build that waits on another shot", async () => {
    const { ctx, second } = await hidden();
    await decide(ctx, second, "rejected");
    const third = await upload(ctx, {
      branch: "feat/x",
      commit: sha(12),
      mergeBase: sha(2),
      ancestors: [sha(1)],
      shots: [{ png: white }, { name: "other", png: blocks(40) }],
    });
    expect(third.status).toBe("changes");
    expect((await stacked(ctx, "feat/child", 20, 12)).status).toBe("changes");
  });

  test("when retention deleted the rejected build and kept the one before it", async () => {
    const { ctx, first, second } = await hidden();
    const user = await upload(ctx, {
      branch: "feat/user",
      commit: sha(15),
      mergeBase: sha(10),
      shots: [{ png: blocks(30) }],
    });
    expect((await onlyShot(ctx, user)).baselineSnapshotId).toBe((await onlyShot(ctx, first)).id);
    await decide(ctx, second, "rejected");
    const old = { createdAt: new Date(Date.now() - 40 * DAY_MS) };
    await ctx.db.update(builds).set(old).where(eq(builds.branch, "feat/x"));
    const store = (orgId: string) => orgSweepBlobs(ctx.blobs.store, orgId);
    const { plan } = await sweepRetention(ctx.db, store, {
      days: 30,
      now: new Date(),
      dryRun: false,
    });
    expect(plan.expired.map((b) => b.id)).toEqual([second.id]);
    expect(plan.keptReferenced).toEqual([first.id]);
    expect((await stacked(ctx, "feat/child", 20, 11)).status).toBe("changes");
  });

  test("when its merge-base is the commit before the rejected one", async () => {
    const { ctx, second } = await hidden();
    await decide(ctx, second, "rejected");
    expect((await stacked(ctx, "feat/child", 20, 10)).status).toBe("changes");
  });

  test("when it sits on the rejected commit itself, and so does a later one stacked there", async () => {
    const { ctx, second } = await hidden();
    await decide(ctx, second, "rejected");
    const rewound = await stacked(ctx, "feat/rewound", 11, 10);
    const child = await stacked(ctx, "feat/child", 20, 11);
    expect([rewound.status, child.status]).toEqual(["changes", "changes"]);
  });
});

describe("what a rejection reaches", () => {
  test("the shot behind is rejected by the same reviewer, and its build fails", async () => {
    const { ctx, first, second } = await hidden();
    const { id } = await onlyShot(ctx, second);
    const { projectId, userId } = ctx;
    const decided = await decideShot(ctx.db, {
      projectId,
      userId,
      snapshotId: id,
      state: "rejected",
    });
    expect(decided.buildIds).toEqual([second.id, first.id]);
    expect((await now(ctx, first)).status).toBe("failed");
    expect(await onlyShot(ctx, first)).toMatchObject({
      reviewState: "rejected",
      reviewedBy: userId,
    });
  });

  test("several masked matches in a row are all crossed", async () => {
    const { ctx } = await onMain();
    const first = await onBranch(ctx, 10, { png: blocks(10), ignore: rightHalf });
    const left = [{ x: 0, y: 0, width: 32, height: 48 }];
    const second = await onBranch(ctx, 11, { png: blocks(10, 40), ignore: left });
    const third = await onBranch(ctx, 12, { png: blocks(20, 40) });
    const ids = await Promise.all([first, second, third].map((b) => onlyShot(ctx, b)));
    expect(ids.map((s) => s.baselineSnapshotId).slice(1)).toEqual([ids[0]?.id, ids[1]?.id]);
    await decide(ctx, third, "rejected");
    expect(await Promise.all([first, second].map((b) => stateOf(ctx, b)))).toEqual([
      "rejected",
      "rejected",
    ]);
  });

  test("a masked match that matches main is crossed", async () => {
    const { ctx, first } = await firstBuild();
    const left = [{ x: 0, y: 0, width: 32, height: 48 }];
    const middle = await onBranch(ctx, 11, { png: blocks(20), ignore: left });
    expect(middle.status).toBe("passed");
    const last = await onBranch(ctx, 12, { png: blocks(10) });
    expect((await onlyShot(ctx, last)).baselineSnapshotId).toBe((await onlyShot(ctx, middle)).id);
    await decide(ctx, last, "rejected");
    expect(await stateOf(ctx, first)).toBe("rejected");
    expect((await stacked(ctx, "feat/child", 20, 10)).status).toBe("changes");
  });

  test("a shot someone accepted stays accepted", async () => {
    const { ctx, first, second } = await hidden();
    await decide(ctx, first, "accepted");
    await decide(ctx, second, "rejected");
    expect(await stateOf(ctx, first)).toBe("accepted");
    expect((await now(ctx, first)).status).toBe("passed");
  });

  test("a shot an earlier accept covers is left as it is", async () => {
    const { ctx } = await onMain();
    const first = await onBranch(ctx, 10, { png: blocks(10), ignore: rightHalf });
    await decide(ctx, first, "accepted");
    const same = await onBranch(ctx, 11, { png: blocks(10, 50), ignore: rightHalf });
    expect(same.status).toBe("passed");
    const masked = await onBranch(ctx, 12, { png: blocks(10, 40) });
    expect((await onlyShot(ctx, masked)).baselineSnapshotId).toBe((await onlyShot(ctx, same)).id);
    await decide(ctx, masked, "rejected");
    expect((await now(ctx, same)).status).toBe("passed");
    expect(await stateOf(ctx, same)).toBe("pending");
  });

  test("a later, different match of the same shot keeps its own decision", async () => {
    const { ctx, first, second } = await hidden();
    const third = await onBranch(ctx, 12, { png: blocks(40) });
    expect((await onlyShot(ctx, third)).baselineSnapshotId).toBe((await onlyShot(ctx, first)).id);
    await decide(ctx, second, "rejected");
    expect(await stateOf(ctx, third)).toBe("pending");
    expect((await now(ctx, third)).status).toBe("changes");
  });

  test("accepting the same pixels on a later build passes a child, and leaves the older shot rejected", async () => {
    const { ctx, first, second } = await hidden();
    await decide(ctx, second, "rejected");
    const again = await onBranch(ctx, 11, { png: blocks(10) });
    expect((await onlyShot(ctx, again)).diffStatus).toBe("changed");
    await decide(ctx, again, "accepted");
    expect(await stateOf(ctx, first)).toBe("rejected");
    expect((await stacked(ctx, "feat/child", 20, 11)).status).toBe("passed");
  });

  test("a refused rejection moves nothing behind it", async () => {
    const { ctx, first, second } = await hidden();
    const { id } = await onlyShot(ctx, second);
    await ctx.db.update(builds).set({ status: "processing" }).where(eq(builds.id, second.id));
    const { projectId, userId } = ctx;
    const rejection = decideShot(ctx.db, { projectId, userId, snapshotId: id, state: "rejected" });
    await expect(rejection).rejects.toThrow("only a diffed build can be reviewed");
    expect(await stateOf(ctx, first)).toBe("pending");
  });
});
