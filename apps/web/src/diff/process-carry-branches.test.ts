import type { diffPngs } from "@slashsuite/pixelslash-engine/diff";
import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { call } from "#/api/test-support";
import { type Build, getBuild } from "#/db/builds";
import { buildView, reviewSnapshot } from "#/db/review";
import { snapshots } from "#/db/schema";
import type { ProcessDeps } from "./process";
import { rerunShots } from "./rerun";
import { type Ctx, context, onlyShot, sha, upload } from "./test-builds";
import { RED, shot } from "./test-shots";

/**
 * Two branches never share one review group: a decision on one branch's change settles neither
 * another branch's nor a build of main. Main holds two shots of the page, the older one with an
 * ignore area over all of it, and a branch's second shot is unchanged against the older one and
 * changed against the newer.
 */

const white = shot();
const block = (x: number) => shot({ blocks: [{ x, y: 20, w: 6, h: 6, rgb: RED }] });
const ignore = [{ x: 0, y: 0, width: 64, height: 48 }];

const now = (ctx: Ctx, build: Build) => getBuild(ctx.db, ctx.projectId, build.id);
const decide = (ctx: Ctx, snapshotId: string, state: "accepted" | "rejected") =>
  reviewSnapshot(ctx.db, { projectId: ctx.projectId, userId: ctx.userId, snapshotId, state });

const deps = (ctx: Ctx, more: Partial<ProcessDeps> = {}): ProcessDeps => ({
  db: ctx.db,
  blobs: ctx.scoped,
  ...more,
});
const failingDiff: typeof diffPngs = () => {
  throw new Error("PNG does not decode");
};
/** A clock that spends the budget on the first compare, so nothing is measured against main. */
const spentBudget = () => {
  let at = 0;
  return () => (at += 20_000);
};

/** Main's two builds of the same image: with the ignore area, then without it. */
async function onMain() {
  const ctx = await context();
  const older = await upload(ctx, {
    branch: "main",
    commit: sha(1),
    shots: [{ png: white, ignore }],
  });
  const newer = await upload(ctx, {
    branch: "main",
    commit: sha(2),
    ancestors: [sha(1)],
    shots: [{ png: white }],
  });
  return { ctx, older, newer };
}

/** One branch's two builds; gives the second. `ancestors` are the commits under its merge-base. */
async function branch(ctx: Ctx, at: number, x: number, ancestors: string[] = []) {
  const name = `feat/${at}`;
  // Sent by hash, so it has no row and goes by the id of main's shot.
  const first = { png: white, ignore, held: true };
  await upload(ctx, { branch: name, commit: sha(at), mergeBase: sha(1), shots: [first] });
  return upload(ctx, {
    branch: name,
    commit: sha(at + 1),
    mergeBase: sha(2),
    ancestors,
    shots: [{ png: block(x) }],
  });
}

describe.each([
  { name: "main dropped an ignore area", ancestors: [sha(1)] },
  { name: "main dropped an ignore area and the older shot is out of reach", ancestors: [] },
])("two branches with different changes: $name", ({ ancestors }) => {
  test.each([
    ["accepted", "passed"],
    ["rejected", "failed"],
  ] as const)("one %s leaves the other and main's builds as they were", async (state, status) => {
    const { ctx, older, newer } = await onMain();
    const x = await branch(ctx, 10, 10, ancestors);
    const y = await branch(ctx, 20, 40, ancestors);
    expect([x.status, y.status]).toEqual(["changes", "changes"]);
    const waiting = await onlyShot(ctx, y);
    const decided = await decide(ctx, (await onlyShot(ctx, x)).id, state);
    expect(decided).toBe(status);
    expect((await now(ctx, y)).status).toBe("changes");
    expect(await onlyShot(ctx, y)).toEqual(waiting);
    expect(waiting).toMatchObject({ diffStatus: "unchanged", reviewState: "pending" });
    expect([(await now(ctx, older)).status, (await now(ctx, newer)).status]).toEqual([
      "passed",
      "passed",
    ]);
    expect((await onlyShot(ctx, older)).reviewState).toBe("accepted");
    expect((await onlyShot(ctx, newer)).reviewState).toBe("accepted");
  });
});

test("a shot that is its own root is carried by the branch's next build, and one accept settles both", async () => {
  const { ctx } = await onMain();
  const second = await branch(ctx, 10, 10);
  const root = await onlyShot(ctx, second);
  expect(root).toMatchObject({ diffStatus: "unchanged", carriedFrom: root.id });
  const third = await upload(ctx, {
    branch: "feat/10",
    commit: sha(12),
    mergeBase: sha(2),
    shots: [{ png: block(10) }],
  });
  const carrier = await onlyShot(ctx, third);
  expect(carrier.carriedFrom).toBe(root.id);
  await decide(ctx, carrier.id, "accepted");
  expect((await now(ctx, second)).status).toBe("passed");
  expect((await now(ctx, third)).status).toBe("passed");
});

test("an accepted shot that is its own root keeps its accept when it is re-run", async () => {
  const { ctx } = await onMain();
  const build = await branch(ctx, 10, 10);
  const { id } = await onlyShot(ctx, build);
  await decide(ctx, id, "accepted");
  expect((await rerunShots(deps(ctx), await now(ctx, build), id)).status).toBe("passed");
  expect(await onlyShot(ctx, build)).toMatchObject({
    reviewState: "accepted",
    reviewedBy: ctx.userId,
    carriedFrom: id,
  });
});

test("a main shot whose own root is deleted is not the root of two branches", async () => {
  const { ctx, older } = await onMain();
  // A flaky shot settled on main keeps the id of the one it repeated after retention deletes that.
  await ctx.db
    .update(snapshots)
    .set({ carriedFrom: "gone" })
    .where(eq(snapshots.buildId, older.id));
  const x = await onlyShot(ctx, await branch(ctx, 10, 10));
  const y = await onlyShot(ctx, await branch(ctx, 20, 40));
  expect([x.carriedFrom, y.carriedFrom]).toEqual([x.id, y.id]);
});

test("the review page reads such a shot as carried from itself, never from main's older commit", async () => {
  const { ctx } = await onMain();
  const build = await branch(ctx, 10, 10);
  const { id } = await onlyShot(ctx, build);
  const view = await buildView(ctx.db, ctx.projectId, build.id);
  expect(view.snapshots).toMatchObject([
    {
      id,
      carriedFrom: id,
      carriedFromBuild: build.id,
      carriedFromCommit: sha(11),
      carriedFromStatus: "unchanged",
    },
  ]);
  const response = await call(ctx.deps, `GET /api/v1/snapshots/${id}`, ctx.acme.token);
  expect(await response.json()).toMatchObject({
    snapshot: {
      awaits_reason: "carried",
      carried_from: { snapshot_id: id, build_id: build.id, commit_sha: sha(11) },
    },
  });
});

describe("re-diffing a shot that is its own root", () => {
  test.each([
    { budget: "left", more: () => ({}), mainDiffStatus: "changed" },
    { budget: "spent", more: () => ({ now: spentBudget() }), mainDiffStatus: null },
  ])("budget $budget: it waits, and once rejected it stays failed", async (row) => {
    const { ctx } = await onMain();
    const build = await branch(ctx, 10, 10);
    const { id } = await onlyShot(ctx, build);
    const rediff = async () =>
      (await rerunShots(deps(ctx, row.more()), await now(ctx, build), id)).status;
    const kept = { diffStatus: "unchanged", mainDiffStatus: row.mainDiffStatus, carriedFrom: id };
    expect(await rediff()).toBe("changes");
    expect(await onlyShot(ctx, build)).toMatchObject({ ...kept, reviewState: "pending" });
    await decide(ctx, id, "rejected");
    expect(await rediff()).toBe("failed");
    expect(await onlyShot(ctx, build)).toMatchObject({ ...kept, reviewState: "rejected" });
  });

  test("rejected, then errored, then re-run: it stays failed", async () => {
    const { ctx } = await onMain();
    const build = await branch(ctx, 10, 10);
    const { id } = await onlyShot(ctx, build);
    await decide(ctx, id, "rejected");
    const broken = deps(ctx, { diff: failingDiff });
    expect((await rerunShots(broken, await now(ctx, build), id)).status).toBe("errored");
    expect((await rerunShots(deps(ctx), await now(ctx, build), null)).status).toBe("failed");
    expect(await onlyShot(ctx, build)).toMatchObject({
      diffStatus: "unchanged",
      mainDiffStatus: "changed",
      reviewState: "rejected",
    });
  });
});
