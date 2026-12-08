import type { diffPngs } from "@slashsuite/pixelslash-engine/diff";
import { describe, expect, test } from "vitest";
import { type Build, getBuild } from "#/db/builds";
import { acceptAllSnapshots, reviewSnapshot } from "#/db/review";
import { NotReviewableError } from "#/db/reviewable";
import { snapshots } from "#/db/schema";
import { must } from "#/test/must";
import { addBoxAndRediff } from "./ignore-box";
import { saveAndRediff } from "./override";
import type { ProcessDeps } from "./process";
import { rerunShots } from "./rerun";
import { type Ctx, type Shot, context, rows, sha, upload } from "./test-builds";
import { RED, shot } from "./test-shots";

/**
 * On every branch but the default one, a re-diff or a resumed run never ends a build `passed` while a
 * shot in it differs from main and nobody accepted that difference, and never drops a rejection.
 */

const BLOCK = { x: 8, y: 8, w: 16, h: 12, rgb: RED };
const LOW = { x: 40, y: 30, w: 6, h: 6, rgb: RED };
const HIGH = { x: 40, y: 8, w: 6, h: 6, rgb: RED };
const FAINT = { x: 1, y: 1, w: 1, h: 1, rgb: [254, 254, 254] as [number, number, number] };

const white = shot();
const red = shot({ blocks: [BLOCK] });
/** 36 px more than `red`, and 228 px from `white`. */
const redAndLow = shot({ blocks: [BLOCK, LOW] });
const mainHome = { name: "home", png: white };
/** Other bytes than main's, so its re-diff calls the engine. */
const home = { name: "home", png: shot({ blocks: [FAINT] }) };

const failingDiff: typeof diffPngs = () => {
  throw new Error("PNG does not decode");
};

const deps = (ctx: Ctx, more: Partial<ProcessDeps> = {}): ProcessDeps => ({
  db: ctx.db,
  blobs: ctx.scoped,
  ...more,
});
const now = (ctx: Ctx, build: Build) => getBuild(ctx.db, ctx.projectId, build.id);
const statusOf = async (ctx: Ctx, build: Build) => (await now(ctx, build)).status;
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
const under100 = async (ctx: Ctx, build: Build) =>
  saveAndRediff(deps(ctx), {
    userId: ctx.userId,
    build: await now(ctx, build),
    target,
    options: { minChangedPixels: 100 },
  });

/** The branch drops `pricing`, its removal is rejected, and a re-run of `home` errors the build. */
async function rejectedRemoval() {
  const ctx = await context();
  await onMain(ctx, [{ png: red }, mainHome]);
  const build = await onFeat(ctx, 2, [home]);
  expect((await named(ctx, build)).diffStatus).toBe("removed");
  await decide(ctx, build, "rejected");
  expect(await rerun(ctx, build, "home", { diff: failingDiff })).toBe("errored");
  return { ctx, build, marker: await named(ctx, build) };
}

describe("a rejected removed marker", () => {
  test("stays rejected when the errored build is re-run", async () => {
    const { ctx, build, marker } = await rejectedRemoval();
    expect(await rerun(ctx, build, null)).toBe("failed");
    expect(await named(ctx, build)).toEqual(marker);
    expect(marker).toMatchObject({
      diffStatus: "removed",
      reviewState: "rejected",
      reviewedBy: ctx.userId,
      mainDiffStatus: null,
    });
    expect(await rows(ctx, build)).toHaveLength(2);
  });

  test("is gone when the commit is sent again with the shot in it", async () => {
    const { ctx } = await rejectedRemoval();
    const again = await onFeat(ctx, 2, [home, { png: redAndLow }]);
    const sent = (await rows(ctx, again)).filter((row) => row.name === "pricing");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ diffStatus: "changed", reviewState: "pending" });
  });
});

describe("an accepted shot that a re-diff reopens", () => {
  test("carries the undecided shot it is now unchanged against", async () => {
    const ctx = await context();
    await onMain(ctx, [mainHome]);
    const a = await onFeat(ctx, 2, [{ png: red }, mainHome]);
    expect(await named(ctx, a)).toMatchObject({ diffStatus: "new", reviewState: "pending" });
    const d = await onFeat(ctx, 3, [{ png: redAndLow }, mainHome]);
    await decide(ctx, d, "accepted");
    const rect = { x: 38, y: 28, width: 10, height: 10 };
    const build = await now(ctx, d);
    expect(
      await addBoxAndRediff(deps(ctx), { userId: ctx.userId, build, target, rect }),
    ).toMatchObject({ status: "changes" });
    expect(await named(ctx, d)).toMatchObject({
      diffStatus: "unchanged",
      reviewState: "pending",
      carriedFrom: (await named(ctx, a)).id,
    });
    await decide(ctx, d, "accepted");
    expect([await statusOf(ctx, a), await statusOf(ctx, d)]).toEqual(["passed", "passed"]);
  });
});

/** A store that runs `sql` once, just before the first statement `on` matches after it is armed. */
async function interleaved() {
  let armed: { on: RegExp; sql: string } | null = null;
  const ctx = await context((query, exec) => {
    if (!armed?.on.test(query)) return;
    const { sql } = armed;
    armed = null;
    exec(sql);
  });
  return {
    ctx,
    arm: (on: RegExp, sql: string) => {
      armed = { on, sql };
    },
    fired: () => armed === null,
  };
}

const reviews = (ctx: Ctx) =>
  ctx.db
    .select({
      id: snapshots.id,
      reviewState: snapshots.reviewState,
      reviewedBy: snapshots.reviewedBy,
      reviewedAt: snapshots.reviewedAt,
    })
    .from(snapshots)
    .orderBy(snapshots.id);

describe("a decision and the claim of a re-diff", () => {
  test.each(["reject", "accept", "accept-all"] as const)(
    "%s is refused, and no build's shot is decided, when the claim lands first",
    async (kind) => {
      const { ctx, arm, fired } = await interleaved();
      await onMain(ctx, [{ png: white }]);
      const first = await onFeat(ctx, 2, [{ png: red }]);
      const build = await onFeat(ctx, 3, [{ png: red }]);
      expect((await named(ctx, build)).carriedFrom).toBe((await named(ctx, first)).id);
      const before = await reviews(ctx);
      arm(/^update /, `update builds set status = 'processing' where id = '${build.id}'`);
      const decision = {
        reject: () => decide(ctx, build, "rejected"),
        accept: () => decide(ctx, build, "accepted"),
        "accept-all": () =>
          acceptAllSnapshots(ctx.db, {
            projectId: ctx.projectId,
            buildId: build.id,
            userId: ctx.userId,
          }),
      }[kind];
      await expect(decision()).rejects.toThrow(NotReviewableError);
      expect(fired()).toBe(true);
      expect(await reviews(ctx)).toEqual(before);
      expect(await statusOf(ctx, first)).toBe("changes");
    },
  );

  test("an accept-all with nothing left to accept is not refused", async () => {
    const ctx = await context();
    await onMain(ctx, [{ png: white }]);
    const build = await onFeat(ctx, 2, [{ png: red }]);
    const input = { projectId: ctx.projectId, buildId: build.id, userId: ctx.userId };
    expect(await acceptAllSnapshots(ctx.db, input)).toBe("passed");
    expect(await acceptAllSnapshots(ctx.db, input)).toBe("passed");
  });

  test("a reject that lands just before the claim outlives the re-diff", async () => {
    const { ctx, arm, fired } = await interleaved();
    await onMain(ctx, [{ png: white }]);
    await decide(ctx, await onFeat(ctx, 2, [{ png: red }]), "accepted");
    const build = await onFeat(ctx, 3, [{ png: redAndLow }]);
    const { id } = await named(ctx, build);
    arm(
      /^update "builds" set "status"/,
      `update snapshots set review_state = 'rejected', reviewed_by = '${ctx.userId}' where id = '${id}'`,
    );
    expect(await under100(ctx, build)).toMatchObject({ status: "failed" });
    expect(fired()).toBe(true);
    expect(await named(ctx, build)).toMatchObject({
      diffStatus: "unchanged",
      mainDiffStatus: "changed",
      reviewState: "rejected",
      reviewedBy: ctx.userId,
    });
  });
});

/**
 * The branch's `accepted` is accepted, `changed` is undecided, and the next build carries it. That
 * build errors, the root is rejected, and an override takes the shot to `unchanged` against
 * `accepted`.
 */
async function rejectedRoot(accepted: Shot["png"], changed: Shot["png"]) {
  const ctx = await context();
  await onMain(ctx, [{ png: white }, mainHome]);
  await decide(ctx, await onFeat(ctx, 2, [{ png: accepted }, home]), "accepted");
  const first = await onFeat(ctx, 3, [{ png: changed }, home]);
  const last = await onFeat(ctx, 4, [{ png: changed }, home]);
  const root = (await named(ctx, first)).id;
  expect((await named(ctx, last)).carriedFrom).toBe(root);
  expect(await rerun(ctx, last, "home", { diff: failingDiff })).toBe("errored");
  await decide(ctx, first, "rejected");
  await under100(ctx, last);
  return { ctx, first, last, root };
}

describe("an errored carrier whose root was rejected", () => {
  test("waits while it differs from main, however often it is re-run", async () => {
    const { ctx, first, last, root } = await rejectedRoot(red, redAndLow);
    const waits = {
      diffStatus: "unchanged",
      mainDiffStatus: "changed",
      reviewState: "pending",
      carriedFrom: root,
    };
    expect(await rerun(ctx, last, null)).toBe("changes");
    expect(await named(ctx, last)).toMatchObject(waits);
    expect(await rerun(ctx, last, "pricing")).toBe("changes");
    expect(await named(ctx, last)).toMatchObject(waits);
    await decide(ctx, last, "accepted");
    expect([await statusOf(ctx, first), await statusOf(ctx, last)]).toEqual(["failed", "passed"]);
    expect((await named(ctx, first)).reviewState).toBe("rejected");
  });

  test("passes when it matches main", async () => {
    const { ctx, last } = await rejectedRoot(
      shot({ blocks: [HIGH] }),
      shot({ blocks: [HIGH, LOW] }),
    );
    expect(await rerun(ctx, last, null)).toBe("passed");
    expect(await named(ctx, last)).toMatchObject({
      mainDiffStatus: "unchanged",
      carriedFrom: null,
    });
  });
});
