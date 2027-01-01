import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { selectBaselines, snapshotKeyOf } from "#/db/baselines";
import { type Build, finaliseBuild } from "#/db/builds";
import { heldBase, holdOf } from "#/db/held-entries";
import { buildView } from "#/db/review";
import { snapshots } from "#/db/schema";
import { unchangedShots } from "#/db/schema-unchanged-shots";
import { must } from "#/test/must";
import {
  type Ctx,
  type Shot,
  FINGERPRINT,
  context,
  diffFinalised,
  open,
  sha,
  upload,
} from "./test-builds";
import { blocks, decide, rightHalf, white as blank } from "./test-masked";
import { RED, shot } from "./test-shots";

/** Which shots sent by hash are held as entries (`heldBase`), field by field and pick by pick. */

const white = shot();
const red = shot({ blocks: [{ x: 8, y: 8, w: 16, h: 12, rgb: RED }] });
const held = (more: Partial<Shot> = {}): Shot => ({
  name: "home",
  png: white,
  held: true,
  ...more,
});
const names = async (ctx: Ctx, build: Build) => ({
  entries: (
    await ctx.db.select().from(unchangedShots).where(eq(unchangedShots.buildId, build.id))
  ).map((e) => e.name),
  rows: (await ctx.db.select().from(snapshots).where(eq(snapshots.buildId, build.id))).map(
    (r) => r.name,
  ),
});

async function mainOf() {
  const ctx = await context();
  const main = await upload(ctx, {
    branch: "main",
    commit: sha(1),
    shots: [{ name: "home", png: white }],
  });
  return { ctx, main };
}

describe("a shot sent by hash with its pick's bytes", () => {
  test.each([
    ["nothing", {}, { entries: ["home"], rows: [] }],
    ["its tags", { tags: ["checkout"] }, { entries: [], rows: ["home"] }],
    ["its diff options", { diff: { threshold: 0.3 } }, { entries: [], rows: ["home"] }],
    [
      "its environment",
      { fingerprint: { ...FINGERPRINT, fonts: "sha256:other" } },
      { entries: [], rows: ["home"] },
    ],
  ])("and %s different is held accordingly", async (_, more, expected) => {
    const { ctx } = await mainOf();
    const next = await open(ctx, {
      branch: "main",
      commit: sha(2),
      ancestors: [sha(1)],
      shots: [held(more)],
    });
    expect(await names(ctx, next)).toEqual(expected);
  });

  test("sent again with other bytes takes a row in place of its entry, listed once", async () => {
    const { ctx } = await mainOf();
    const next = await open(ctx, {
      branch: "feature",
      commit: sha(2),
      mergeBase: sha(1),
      shots: [held(), { name: "home", png: red }],
    });
    expect(await names(ctx, next)).toEqual({ entries: [], rows: ["home"] });
    const done = await diffFinalised(ctx, await finaliseBuild(ctx.db, next, 1));
    expect(done.status).toBe("changes");
    const view = await buildView(ctx.db, ctx.projectId, next.id);
    expect(view.snapshots.map((s) => `${s.name}:${s.diffStatus}`)).toEqual(["home:changed"]);
  });
});

test("a pick that carries an open change holds nothing, on any branch", async () => {
  const { ctx } = await mainOf();
  const branch = { branch: "feature", mergeBase: sha(1) };
  const first = await upload(ctx, {
    ...branch,
    commit: sha(2),
    shots: [{ name: "home", png: red }],
  });
  expect(first.status).toBe("changes");
  const next = await open(ctx, { ...branch, commit: sha(3), ancestors: [sha(2)], shots: [] });
  const [own] = await ctx.db.select().from(snapshots).where(eq(snapshots.buildId, first.id));
  const key = snapshotKeyOf(must(own));
  const keys = new Set([key]);
  const baselines = await selectBaselines(ctx.db, next, keys);
  const picked = must(baselines.byKey.get(key));
  expect(picked.carry).not.toBeNull();
  const [base] = await ctx.db.select().from(snapshots).where(eq(snapshots.id, picked.shot.id));
  // Off the main check, so the carry alone decides.
  const hold = await holdOf(ctx.db, next, {
    baselines,
    onBranch: false,
    ci: false,
    keys,
    ownRows: [],
  });
  expect(heldBase(must(base), hold)).toBeNull();
  const uncarried = new Map([[key, { ...picked, carry: null }]]);
  expect(heldBase(must(base), { ...hold, baselines: { ...baselines, byKey: uncarried } })).toBe(
    picked.shot.id,
  );
});

test("a shot whose pick moves to main's past a rebase is not held against the pick", async () => {
  const ctx = await context();
  await upload(ctx, { branch: "main", commit: sha(1), shots: [{ png: blank }] });
  const before = await upload(ctx, {
    branch: "feat/child",
    commit: sha(20),
    mergeBase: sha(1),
    shots: [{ png: blank }],
  });
  const parent = await upload(ctx, {
    branch: "feat/x",
    commit: sha(10),
    mergeBase: sha(1),
    shots: [{ png: blocks(10), ignore: rightHalf }],
  });
  await decide(ctx, parent, "accepted");
  const next = await open(ctx, {
    branch: "feat/child",
    commit: sha(21),
    mergeBase: sha(10),
    ancestors: [sha(1)],
    shots: [],
  });
  const [prior] = await ctx.db.select().from(snapshots).where(eq(snapshots.buildId, before.id));
  // The parent's row stands in for the rebased shot: it declares the area and has its bytes.
  const [rebased] = await ctx.db.select().from(snapshots).where(eq(snapshots.buildId, parent.id));
  const key = snapshotKeyOf(must(rebased));
  const keys = new Set([key]);
  const baselines = await selectBaselines(ctx.db, next, keys);
  expect(must(baselines.byKey.get(key)).shot.id).toBe(must(prior).id);
  expect(baselines.ownMoved?.has(key)).toBe(true);
  // Off the main check, and with a base equal to the shot field by field, so the move alone decides.
  const hold = await holdOf(ctx.db, next, {
    baselines,
    onBranch: false,
    ci: false,
    keys,
    ownRows: [],
  });
  const bases = new Map([[must(prior).id, must(rebased)]]);
  expect(heldBase(must(rebased), { ...hold, bases })).toBeNull();
  const unmoved = { ...baselines, ownMoved: new Set<string>() };
  expect(heldBase(must(rebased), { ...hold, bases, baselines: unmoved })).toBe(must(prior).id);
});
