import type { diffPngs } from "@slashsuite/pixelslash-engine/diff";
import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { type Build, getBuild } from "#/db/builds";
import { acceptAllSnapshots, reviewSnapshot } from "#/db/review";
import { builds, snapshots } from "#/db/schema";
import { must } from "#/test/must";
import { addBoxAndRediff } from "./ignore-box";
import { saveAndRediff } from "./override";
import type { ProcessDeps } from "./process";
import { rerunShots } from "./rerun";
import { type Ctx, type Shot, context, onlyShot, rows, sha, upload } from "./test-builds";
import { RED, shot } from "./test-shots";

/**
 * A re-diff never passes a branch shot that was rejected, or that waits on a carried change, unless
 * the shot is shown to match main.
 */

const BLOCK = { x: 8, y: 8, w: 16, h: 12, rgb: RED };
const white = shot();
const red = shot({ blocks: [BLOCK] });
/** 36 px more than `red`: under a `minChangedPixels` of 100, which the 192 px of `red` are over. */
const redAndFaint = shot({ blocks: [BLOCK, { x: 40, y: 30, w: 6, h: 6, rgb: RED }] });
const wholeTest = { name: "pricing", variant: null };

const deps = (ctx: Ctx, more: Partial<ProcessDeps> = {}): ProcessDeps => ({
  db: ctx.db,
  blobs: ctx.scoped,
  ...more,
});

const failingDiff: typeof diffPngs = () => {
  throw new Error("PNG does not decode");
};

/** The same test in two variants. */
const both = (png: Shot["png"]): Shot[] => [
  { png },
  { png, renderer: { platform: "linux", browser: "chromium-beta" } },
];

/** A clock that spends the budget on the first compare, so nothing is measured against main. */
function spentBudget() {
  let at = 0;
  return () => (at += 20_000);
}

const now = (ctx: Ctx, build: Build) => getBuild(ctx.db, ctx.projectId, build.id);
const onMain = (ctx: Ctx, shots: Shot[]) => upload(ctx, { branch: "main", commit: sha(1), shots });
const onFeat = (ctx: Ctx, commit: number, shots: Shot[]) =>
  upload(ctx, { branch: "feat", commit: sha(commit), mergeBase: sha(1), shots });

const decide = (ctx: Ctx, snapshotId: string, state: "accepted" | "rejected") =>
  reviewSnapshot(ctx.db, { projectId: ctx.projectId, userId: ctx.userId, snapshotId, state });

/**
 * Three branch builds of a shot main does not hold. The middle one ended `passed` carrying nothing,
 * as builds did before PS-284, so the newest carries the open change from it. Rejecting the newest
 * rejects the middle one too, and a re-diff then compares the newest with the first build's shot.
 */
async function theChain(newest: Shot = { png: red }) {
  const ctx = await context();
  await onMain(ctx, [{ name: "home", png: white }]);
  const home = { name: "home", png: white };
  const first = await onFeat(ctx, 2, [{ png: red }, home]);
  const middle = await onFeat(ctx, 3, [{ png: red }, home]);
  await ctx.db.update(snapshots).set({ carriedFrom: null }).where(eq(snapshots.buildId, middle.id));
  await ctx.db.update(builds).set({ status: "passed" }).where(eq(builds.id, middle.id));
  const last = await onFeat(ctx, 4, [newest, home]);
  const pricing = async (build: Build) =>
    must(
      (await rows(ctx, build)).find((r) => r.name === "pricing"),
      "pricing",
    );
  const before = await pricing(last);
  expect(last.status).toBe("changes");
  expect(before).toMatchObject({ diffStatus: "unchanged", mainDiffStatus: "new" });
  expect(before.carriedFrom).toBe((await pricing(middle)).id);
  return { ctx, first, last, pricing, before };
}

/** The shot as a reject leaves it, which a re-diff must not move. */
async function rejected(chain: Awaited<ReturnType<typeof theChain>>) {
  const { ctx, last, pricing, before } = chain;
  expect(await decide(ctx, before.id, "rejected")).toBe("failed");
  const { reviewState, reviewedBy, reviewedAt, carriedFrom } = await pricing(last);
  expect(reviewedBy).toBe(ctx.userId);
  return { reviewState, reviewedBy, reviewedAt, carriedFrom };
}

describe("re-diffing a rejected shot that differs from main", () => {
  test("a picked shot stays rejected, with its reviewer and its carry", async () => {
    const chain = await theChain();
    const { ctx, last, pricing, before } = chain;
    const review = await rejected(chain);
    const result = await rerunShots(deps(ctx), await now(ctx, last), before.id);
    expect(result.status).toBe("failed");
    expect(await pricing(last)).toMatchObject({
      ...review,
      diffStatus: "unchanged",
      mainDiffStatus: "new",
    });
  });

  test("a shot accepted further back in the chain does not lift the rejection", async () => {
    const chain = await theChain();
    const { ctx, first, last, pricing, before } = chain;
    const review = await rejected(chain);
    await decide(ctx, (await pricing(first)).id, "accepted");
    const result = await rerunShots(deps(ctx), await now(ctx, last), before.id);
    expect(result.status).toBe("failed");
    const after = await pricing(last);
    expect(after).toMatchObject({ ...review, diffStatus: "unchanged" });
    expect(after.baselineSnapshotId).toBe((await pricing(first)).id);
  });

  test("a comparison with main the budget left out does not lift it", async () => {
    const chain = await theChain();
    const { ctx, last, pricing, before } = chain;
    const review = await rejected(chain);
    const spent = deps(ctx, { now: spentBudget() });
    expect((await rerunShots(spent, await now(ctx, last), before.id)).status).toBe("failed");
    expect(await pricing(last)).toMatchObject({ ...review, mainDiffStatus: null });
  });

  test("a re-diff that errors, then is re-run, does not pass it", async () => {
    // Not the same bytes as its baseline, so the re-diff calls the engine.
    const chain = await theChain({ png: redAndFaint, diff: { minChangedPixels: 100 } });
    const { ctx, last, pricing, before } = chain;
    const { reviewState, reviewedBy, reviewedAt } = await rejected(chain);
    const errored = await rerunShots(
      deps(ctx, { diff: failingDiff }),
      await now(ctx, last),
      before.id,
    );
    expect(errored.status).toBe("errored");
    expect((await rerunShots(deps(ctx), await now(ctx, last), null)).status).toBe("failed");
    expect(await pricing(last)).toMatchObject({
      diffStatus: "unchanged",
      reviewState,
      reviewedBy,
      reviewedAt,
    });
  });

  test("a re-diff that finds its baseline in another environment keeps it", async () => {
    const chain = await theChain();
    const { ctx, last, pricing, before } = chain;
    const review = await rejected(chain);
    await ctx.db
      .update(snapshots)
      .set({ envFingerprint: '{"image":"sha256:other"}' })
      .where(eq(snapshots.id, before.id));
    const result = await rerunShots(deps(ctx), await now(ctx, last), before.id);
    expect(result.status).toBe("errored");
    expect(await pricing(last)).toMatchObject({
      ...review,
      diffStatus: null,
      rebaselineNeeded: true,
    });
  });

  test("a rejected shot outside the re-diff is untouched", async () => {
    const chain = await theChain();
    const { ctx, last, pricing } = chain;
    await rejected(chain);
    const held = await pricing(last);
    const home = must(
      (await rows(ctx, last)).find((r) => r.name === "home"),
      "home",
    );
    expect((await rerunShots(deps(ctx), await now(ctx, last), home.id)).status).toBe("failed");
    expect(await pricing(last)).toEqual(held);
  });

  test("an override that only covers the change since the branch's last shot keeps every rejection", async () => {
    const ctx = await context();
    await onMain(ctx, both(white));
    const accepted = await onFeat(ctx, 2, both(red));
    await acceptAllSnapshots(ctx.db, {
      projectId: ctx.projectId,
      buildId: accepted.id,
      userId: ctx.userId,
    });
    const build = await onFeat(ctx, 3, both(redAndFaint));
    const before = await rows(ctx, build);
    expect(before.map((r) => r.diffStatus)).toEqual(["changed", "changed"]);
    // Two reviewers rejecting at once: a build that has failed takes no further decision.
    await decide(ctx, must(before[0], "shot").id, "rejected");
    await ctx.db
      .update(snapshots)
      .set({ reviewState: "rejected", reviewedBy: ctx.userId, reviewedAt: new Date() })
      .where(eq(snapshots.buildId, build.id));

    const saved = await saveAndRediff(deps(ctx), {
      userId: ctx.userId,
      build: await now(ctx, build),
      target: wholeTest,
      options: { minChangedPixels: 100 },
    });
    expect(saved).toMatchObject({ rediffed: 2, status: "failed" });
    const after = await rows(ctx, build);
    expect(after.map((r) => [r.diffStatus, r.mainDiffStatus, r.reviewState, r.reviewedBy])).toEqual(
      before.map(() => ["unchanged", "changed", "rejected", ctx.userId]),
    );
  });
});

describe("re-diffing a pending shot that carries a change", () => {
  test("it keeps its carry and waits when the budget left main out", async () => {
    const { ctx, last, pricing, before } = await theChain();
    const spent = deps(ctx, { now: spentBudget() });
    expect((await rerunShots(spent, await now(ctx, last), before.id)).status).toBe("changes");
    expect(await pricing(last)).toMatchObject({
      reviewState: "pending",
      carriedFrom: before.carriedFrom,
      mainDiffStatus: null,
    });
  });
});

describe("a match with main lifts a rejection", () => {
  test("measured against main, though the result against its own baseline did not move", async () => {
    const ctx = await context();
    await onMain(ctx, [{ png: white }]);
    const first = await onFeat(ctx, 2, [{ png: red }]);
    await decide(ctx, (await onlyShot(ctx, first)).id, "accepted");
    const build = await onFeat(ctx, 3, [{ png: red }]);
    const before = await onlyShot(ctx, build);
    expect(before).toMatchObject({ diffStatus: "unchanged", mainDiffStatus: "changed" });
    expect(before.carriedFrom).toBeNull();
    expect(await decide(ctx, before.id, "rejected")).toBe("failed");

    const saved = await addBoxAndRediff(deps(ctx), {
      userId: ctx.userId,
      build: await now(ctx, build),
      target: wholeTest,
      rect: { x: 0, y: 0, width: 40, height: 30 },
    });
    expect(saved).toMatchObject({ rediffed: 1, status: "passed" });
    expect(await onlyShot(ctx, build)).toMatchObject({
      diffResult: before.diffResult,
      baselineSnapshotId: before.baselineSnapshotId,
      mainDiffStatus: "unchanged",
      reviewState: "pending",
      reviewedBy: null,
    });
  });

  test("unchanged against a baseline that is main's shot, with nothing left to measure main again", async () => {
    const ctx = await context();
    await onMain(ctx, [{ png: white }]);
    const build = await onFeat(ctx, 2, [{ png: red }]);
    await decide(ctx, (await onlyShot(ctx, build)).id, "rejected");
    const saved = await saveAndRediff(deps(ctx, { now: spentBudget() }), {
      userId: ctx.userId,
      build: await now(ctx, build),
      target: wholeTest,
      options: { minChangedPixels: 1000 },
    });
    expect(saved).toMatchObject({ rediffed: 1, status: "passed" });
    expect(await onlyShot(ctx, build)).toMatchObject({
      diffStatus: "unchanged",
      mainDiffStatus: null,
      reviewState: "pending",
      reviewedBy: null,
    });
  });
});
