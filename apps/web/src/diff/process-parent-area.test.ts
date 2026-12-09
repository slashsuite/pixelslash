import { describe, expect, test } from "vitest";
import type { Build } from "#/db/builds";
import { must } from "#/test/must";
import { type ProcessDeps, processBuild } from "./process";
import { rediffShots } from "./rerun";
import { type Ctx, type Shot, context, onlyShot, sha, upload } from "./test-builds";
import { blocks, decide, everywhere, now, onBranch, onMain, white } from "./test-masked";

/**
 * A branch stacked on an accepted shot is not passed by that shot's ignore area: when the child does
 * not declare the area, it is measured against the default branch's shot. Main holds the page twice,
 * the older shot with an ignore area over all of it and the newer with none.
 */

/** A build of `feat/child`, stacked on the parent's first commit. */
const child = (ctx: Ctx, commit: number, sent: Shot = { png: blocks(10) }) =>
  upload(ctx, {
    branch: "feat/child",
    commit: sha(commit),
    mergeBase: sha(10),
    ancestors: [sha(2), sha(1)],
    shots: [sent],
  });

/** The parent branch's first shot, with the area, accepted by name. */
async function acceptedParent(png = white) {
  const { ctx, newer } = await onMain();
  const parent = await upload(ctx, {
    branch: "feat/x",
    commit: sha(10),
    mergeBase: sha(1),
    shots: [{ png, ignore: everywhere }],
  });
  await decide(ctx, parent, "accepted");
  return { ctx, newer, parent };
}

const failingDiff = () => {
  throw new Error("PNG does not decode");
};

const deps = (ctx: Ctx, more: Partial<ProcessDeps> = {}): ProcessDeps => ({
  db: ctx.db,
  blobs: ctx.scoped,
  ...more,
});

/** A clock that spends the budget on the first compare, so nothing is measured against main. */
const spentBudget = () => {
  let at = 0;
  return () => (at += 20_000);
};

const rediff = async (ctx: Ctx, build: Build, more: Partial<ProcessDeps> = {}) =>
  rediffShots(deps(ctx, more), await now(ctx, build), [(await onlyShot(ctx, build)).id]);

describe("a child that does not declare the accepted parent's area is asked", () => {
  test("when the parent's next build showed the change and it was rejected", async () => {
    const { ctx, parent } = await acceptedParent();
    const next = await onBranch(ctx, 11, { png: blocks(10) });
    expect(await decide(ctx, next, "rejected")).toBe("failed");
    expect((await child(ctx, 20)).status).toBe("changes");
    expect((await onlyShot(ctx, parent)).reviewState).toBe("accepted");
  });

  test("when nobody ever saw the change", async () => {
    const { ctx, newer, parent } = await acceptedParent();
    const build = await child(ctx, 20);
    expect(build.status).toBe("changes");
    const row = await onlyShot(ctx, build);
    expect(row).toMatchObject({
      diffStatus: "unchanged",
      baselineSnapshotId: (await onlyShot(ctx, parent)).id,
      mainDiffStatus: "changed",
      mainBaselineSnapshotId: (await onlyShot(ctx, newer)).id,
      carriedFrom: row.id,
    });
  });

  test("once: the same pixels again wait with the first, and one accept passes every upload", async () => {
    const { ctx } = await acceptedParent();
    const first = await child(ctx, 20);
    const second = await child(ctx, 21);
    expect(second.status).toBe("changes");
    expect(await onlyShot(ctx, second)).toMatchObject({
      carriedFrom: (await onlyShot(ctx, first)).id,
      mainDiffStatus: "changed",
    });
    await decide(ctx, first, "accepted");
    expect((await now(ctx, first)).status).toBe("passed");
    expect((await now(ctx, second)).status).toBe("passed");
    expect((await child(ctx, 22)).status).toBe("passed");
  });

  test("once, when the default branch never held the key", async () => {
    const ctx = await context();
    await upload(ctx, {
      branch: "main",
      commit: sha(1),
      shots: [{ name: "home", png: white }],
    });
    const parent = await upload(ctx, {
      branch: "feat/x",
      commit: sha(10),
      mergeBase: sha(1),
      shots: [{ png: white, ignore: everywhere }],
    });
    await decide(ctx, parent, "accepted");
    const first = await child(ctx, 20);
    expect(first.status).toBe("changes");
    expect((await onlyShot(ctx, first)).mainDiffStatus).toBe("new");
    expect(await decide(ctx, first, "accepted")).toBe("passed");
    const second = await child(ctx, 21);
    expect(second.status).toBe("passed");
    expect((await onlyShot(ctx, second)).baselineSnapshotId).toBe((await onlyShot(ctx, first)).id);
  });
});

describe("a child passes without being asked", () => {
  test("when it declares the area itself", async () => {
    const { ctx, parent } = await acceptedParent();
    const build = await child(ctx, 20, { png: blocks(10), ignore: everywhere });
    expect(build.status).toBe("passed");
    expect((await onlyShot(ctx, build)).mainBaselineSnapshotId).toBe(
      (await onlyShot(ctx, parent)).id,
    );
  });

  test("when it has the accepted shot's exact bytes", async () => {
    // Not main's bytes, so only the accept can pass it.
    const { ctx, parent } = await acceptedParent(blocks(30));
    const build = await child(ctx, 20, { png: blocks(30) });
    expect(build.status).toBe("passed");
    expect((await onlyShot(ctx, build)).mainBaselineSnapshotId).toBe(
      (await onlyShot(ctx, parent)).id,
    );
  });
});

describe("re-running the child's shot", () => {
  test("it still waits when the budget left main out", async () => {
    const { ctx } = await acceptedParent();
    const build = await child(ctx, 20);
    const before = await onlyShot(ctx, build);
    expect((await rediff(ctx, build, { now: spentBudget() })).status).toBe("changes");
    expect(await onlyShot(ctx, build)).toMatchObject({
      reviewState: "pending",
      carriedFrom: must(before.carriedFrom, "carry"),
      mainDiffStatus: null,
    });
  });

  test("it still waits when that run errored and the next left main out", async () => {
    const { ctx } = await acceptedParent();
    const build = await child(ctx, 20);
    expect((await rediff(ctx, build, { diff: failingDiff })).status).toBe("errored");
    const resumed = await processBuild(deps(ctx, { now: spentBudget() }), await now(ctx, build));
    expect(resumed.status).toBe("changes");
    expect((await onlyShot(ctx, build)).mainDiffStatus).toBe(null);
  });

  test.each([
    { name: "with budget", more: () => ({}), main: "changed" },
    { name: "with no budget left", more: () => ({ now: spentBudget() }), main: null },
  ])("a rejection stands, $name", async ({ more, main }) => {
    const { ctx } = await acceptedParent();
    const build = await child(ctx, 20);
    expect(await decide(ctx, build, "rejected")).toBe("failed");
    expect((await rediff(ctx, build, more())).status).toBe("failed");
    expect(await onlyShot(ctx, build)).toMatchObject({
      reviewState: "rejected",
      mainDiffStatus: main,
    });
  });
});
