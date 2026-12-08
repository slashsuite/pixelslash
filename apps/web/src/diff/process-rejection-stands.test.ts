import type { diffPngs } from "@slashsuite/pixelslash-engine/diff";
import { and, eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { type Build, getBuild } from "#/db/builds";
import { reviewSnapshot } from "#/db/review";
import { builds, snapshots } from "#/db/schema";
import { must } from "#/test/must";
import { addBoxAndRediff } from "./ignore-box";
import { saveAndRediff } from "./override";
import type { ProcessDeps } from "./process";
import { rerunShots } from "./rerun";
import { type Ctx, type Shot, context, rows, sha, upload } from "./test-builds";
import { RED, shot } from "./test-shots";

/**
 * On every branch but the default one, a rejection outlives every re-diff until the shot is measured
 * to match main, and a carried change that waits outlives a run that could not measure it.
 */

const BLOCK = { x: 8, y: 8, w: 16, h: 12, rgb: RED };
const LOW = { x: 40, y: 30, w: 6, h: 6, rgb: RED };
const HIGH = { x: 40, y: 8, w: 6, h: 6, rgb: RED };
const overLow = { x: 38, y: 28, width: 10, height: 10 };
const overHigh = { x: 38, y: 6, width: 10, height: 10 };

const white = shot();
const red = shot({ blocks: [BLOCK] });
/** 36 px more than `red`: under a `minChangedPixels` of 100, which the 192 px of `red` are over. */
const redAndLow = shot({ blocks: [BLOCK, LOW] });
const under100 = { minChangedPixels: 100 };

const deps = (ctx: Ctx, more: Partial<ProcessDeps> = {}): ProcessDeps => ({
  db: ctx.db,
  blobs: ctx.scoped,
  ...more,
});

const failingDiff: typeof diffPngs = () => {
  throw new Error("PNG does not decode");
};

/** A clock that spends the budget on the first compare, so nothing is measured against main. */
function spentBudget() {
  let at = 0;
  return () => (at += 20_000);
}

const now = (ctx: Ctx, build: Build) => getBuild(ctx.db, ctx.projectId, build.id);
const onMain = (ctx: Ctx, shots: Shot[]) => upload(ctx, { branch: "main", commit: sha(1), shots });
const onFeat = (ctx: Ctx, commit: number, shots: Shot[]) =>
  upload(ctx, { branch: "feat", commit: sha(commit), mergeBase: sha(1), shots });
const named = async (ctx: Ctx, build: Build, name = "pricing") =>
  must(
    (await rows(ctx, build)).find((r) => r.name === name),
    name,
  );
const decide = async (ctx: Ctx, build: Build, state: "accepted" | "rejected") =>
  reviewSnapshot(ctx.db, {
    projectId: ctx.projectId,
    userId: ctx.userId,
    snapshotId: (await named(ctx, build)).id,
    state,
  });

const rerun = async (ctx: Ctx, build: Build, name: string | null, more?: Partial<ProcessDeps>) => {
  const id = name === null ? null : (await named(ctx, build, name)).id;
  return (await rerunShots(deps(ctx, more), await now(ctx, build), id)).status;
};
const target = { name: "pricing", variant: null };
const box = async (ctx: Ctx, build: Build, rect: typeof overLow) =>
  addBoxAndRediff(deps(ctx), { userId: ctx.userId, build: await now(ctx, build), target, rect });
const override = async (ctx: Ctx, build: Build, options: { minChangedPixels: number }) =>
  saveAndRediff(deps(ctx), { userId: ctx.userId, build: await now(ctx, build), target, options });

/** Main is white, and the branch's `red` is accepted. */
async function redAccepted() {
  const ctx = await context();
  await onMain(ctx, [{ png: white }]);
  await decide(ctx, await onFeat(ctx, 2, [{ png: red }]), "accepted");
  return ctx;
}

/** The build failed, and the shot is still rejected by its reviewer. */
async function expectRejected(ctx: Ctx, build: Build, more: object = {}) {
  expect((await now(ctx, build)).status).toBe("failed");
  expect(await named(ctx, build)).toMatchObject({
    reviewState: "rejected",
    reviewedBy: ctx.userId,
    ...more,
  });
}

describe("a rejection outlives every re-diff until the shot matches main", () => {
  test("two ignore boxes, one after the other", async () => {
    const ctx = await redAccepted();
    const build = await onFeat(ctx, 3, [{ png: shot({ blocks: [BLOCK, LOW, HIGH] }) }]);
    await decide(ctx, build, "rejected");
    expect(await box(ctx, build, overLow)).toMatchObject({ rediffed: 1, status: "failed" });
    await expectRejected(ctx, build, { diffStatus: "changed", carriedFrom: null });
    expect(await box(ctx, build, overHigh)).toMatchObject({ rediffed: 1, status: "failed" });
    await expectRejected(ctx, build, { diffStatus: "unchanged", mainDiffStatus: "changed" });
  });

  test("a plain re-run of a carrier, then an override", async () => {
    const ctx = await redAccepted();
    const first = await onFeat(ctx, 3, [{ png: redAndLow }]);
    const build = await onFeat(ctx, 4, [{ png: redAndLow }]);
    expect((await named(ctx, build)).carriedFrom).toBe((await named(ctx, first)).id);
    await decide(ctx, build, "rejected");
    expect((await now(ctx, first)).status).toBe("failed");
    await rerun(ctx, build, "pricing");
    // It shows a change of its own now, so it carries none.
    await expectRejected(ctx, build, { diffStatus: "changed", carriedFrom: null });
    await override(ctx, build, under100);
    await expectRejected(ctx, build, { diffStatus: "unchanged", mainDiffStatus: "changed" });
  });

  test("a flaky shot with policy skip, and a box over part of its change", async () => {
    const ctx = await context();
    await onMain(ctx, [{ png: white }]);
    const record = { runs: 3, differed: [2], regions: [], engineVersion: "0.1.0" };
    const flake = {
      record: { ...record, policy: "skip" as const },
      captures: [{ run: 2, png: red.buffer }],
    };
    const build = await onFeat(ctx, 2, [{ png: redAndLow, flaky: "skip", flake }]);
    expect(build.status).toBe("passed");
    await decide(ctx, build, "rejected");
    await box(ctx, build, overLow);
    await expectRejected(ctx, build, { diffStatus: "changed", flakyPolicy: "skip" });
  });

  test("an override saved while the build is errored, even one that makes it match main", async () => {
    const ctx = await context();
    await onMain(ctx, [{ png: white }, { name: "home", png: white }]);
    const faint = { x: 1, y: 1, w: 1, h: 1, rgb: [254, 254, 254] as [number, number, number] };
    // Other bytes than main's, so its re-diff calls the engine.
    const build = await onFeat(ctx, 2, [
      { png: red },
      { name: "home", png: shot({ blocks: [faint] }) },
    ]);
    await decide(ctx, build, "rejected");
    expect(await rerun(ctx, build, "home", { diff: failingDiff })).toBe("errored");
    await override(ctx, build, { minChangedPixels: 1000 });
    await rerun(ctx, build, null);
    await expectRejected(ctx, build, { diffStatus: "unchanged", mainDiffStatus: "unchanged" });
  });

  test("still changed against its own baseline, a match with main lifts it to pending", async () => {
    const ctx = await redAccepted();
    const build = await onFeat(ctx, 3, [{ png: shot({ blocks: [LOW] }) }]);
    expect((await named(ctx, build)).mainDiffStatus).toBe("changed");
    await decide(ctx, build, "rejected");
    expect(await box(ctx, build, overLow)).toMatchObject({ status: "changes" });
    expect(await named(ctx, build)).toMatchObject({
      diffStatus: "changed",
      mainDiffStatus: "unchanged",
      reviewState: "pending",
      reviewedBy: null,
    });
  });

  test("the default branch accepts a re-diffed shot whose result moved", async () => {
    const ctx = await context();
    await onMain(ctx, [{ png: white }]);
    const build = await upload(ctx, { branch: "main", commit: sha(2), shots: [{ png: red }] });
    await ctx.db
      .update(snapshots)
      .set({ reviewState: "rejected", reviewedBy: ctx.userId })
      .where(eq(snapshots.buildId, build.id));
    expect(await override(ctx, build, { minChangedPixels: 1000 })).toMatchObject({
      status: "passed",
    });
    expect((await named(ctx, build)).reviewState).toBe("accepted");
  });
});

/**
 * Three branch builds of a shot main does not hold. The middle one ended `passed` carrying nothing,
 * as builds did before PS-284, so only the comparison with main makes the newest carry from it.
 */
async function carrier() {
  const ctx = await context();
  // Sorts after `pricing`, so a run measures it second.
  const support = { name: "support", png: white };
  await onMain(ctx, [support]);
  const first = await onFeat(ctx, 2, [{ png: red }, support]);
  const middle = await onFeat(ctx, 3, [{ png: red }, support]);
  await ctx.db.update(snapshots).set({ carriedFrom: null }).where(eq(snapshots.buildId, middle.id));
  await ctx.db.update(builds).set({ status: "passed" }).where(eq(builds.id, middle.id));
  // Not the same bytes as its baseline, so a re-diff calls the engine.
  const last = await onFeat(ctx, 4, [{ png: redAndLow, diff: under100 }, support]);
  const root = (await named(ctx, middle)).id;
  expect(await named(ctx, last)).toMatchObject({ diffStatus: "unchanged", carriedFrom: root });
  return { ctx, first, middle, last, root };
}

const setShot = (
  ctx: Ctx,
  build: Build,
  name: string,
  set: Partial<typeof snapshots.$inferInsert>,
) =>
  ctx.db
    .update(snapshots)
    .set(set)
    .where(and(eq(snapshots.buildId, build.id), eq(snapshots.name, name)));

describe("a pending carrier whose re-diff errored, re-run with main not measured", () => {
  test("keeps its carry and waits", async () => {
    const { ctx, last, root } = await carrier();
    expect(await rerun(ctx, last, "pricing", { diff: failingDiff })).toBe("errored");
    expect(await rerun(ctx, last, null, { now: spentBudget() })).toBe("changes");
    expect(await named(ctx, last)).toMatchObject({
      reviewState: "pending",
      carriedFrom: root,
      mainDiffStatus: null,
    });
  });

  test("keeps it when the re-diff found its baseline in another environment", async () => {
    const { ctx, last, root } = await carrier();
    const { envFingerprint } = await named(ctx, last);
    await setShot(ctx, last, "pricing", { envFingerprint: '{"image":"sha256:other"}' });
    expect(await rerun(ctx, last, "pricing")).toBe("errored");
    expect(await named(ctx, last)).toMatchObject({ rebaselineNeeded: true, carriedFrom: root });
    // It is not handled again, so the one shot the budget has room for is the next.
    await setShot(ctx, last, "support", { diffStatus: null });
    expect(await rerun(ctx, last, null, { now: spentBudget() })).toBe("errored");
    expect((await named(ctx, last, "support")).diffStatus).toBe("unchanged");
    const unmeasured = { rebaselineNeeded: false, mainDiffStatus: null };
    await setShot(ctx, last, "pricing", { envFingerprint, ...unmeasured });
    expect(await rerun(ctx, last, null, { now: spentBudget() })).toBe("changes");
    expect(await named(ctx, last)).toMatchObject({ carriedFrom: root, mainDiffStatus: null });
  });

  test("passes once the root it carries is accepted", async () => {
    const { ctx, middle, last } = await carrier();
    expect(await rerun(ctx, last, "pricing", { diff: failingDiff })).toBe("errored");
    await decide(ctx, middle, "accepted");
    expect(await rerun(ctx, last, null, { now: spentBudget() })).toBe("passed");
    expect((await named(ctx, last)).carriedFrom).toBeNull();
  });

  test("waits when retention deleted the root", async () => {
    const { ctx, first, last } = await carrier();
    const { id } = await named(ctx, first);
    await setShot(ctx, last, "pricing", { carriedFrom: id });
    expect(await rerun(ctx, last, "pricing", { diff: failingDiff })).toBe("errored");
    await ctx.db.delete(snapshots).where(eq(snapshots.id, id));
    expect(await rerun(ctx, last, null, { now: spentBudget() })).toBe("changes");
    expect((await named(ctx, last)).carriedFrom).toBe(id);
  });

  test("keeps it over a run the budget stopped, and is not measured again by the next", async () => {
    const { ctx, last, root } = await carrier();
    expect(await rerun(ctx, last, "pricing", { diff: failingDiff })).toBe("errored");
    // A second shot to measure: each run has the budget for one.
    await setShot(ctx, last, "support", { diffStatus: null });
    expect(await rerun(ctx, last, null, { now: spentBudget() })).toBe("errored");
    expect(await named(ctx, last)).toMatchObject({ diffStatus: "unchanged", carriedFrom: root });
    expect(await rerun(ctx, last, null, { now: spentBudget() })).toBe("changes");
    expect((await named(ctx, last)).carriedFrom).toBe(root);
  });
});
