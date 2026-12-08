import { diffPngs } from "@slashsuite/pixelslash-engine/diff";
import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { ABANDONED_AFTER_MS, ABANDONED_REASON, sweepAbandoned } from "#/db/abandoned";
import { createBuild, getBuild } from "#/db/builds";
import { setDiffLocation } from "#/db/orgs";
import { reviewSnapshot } from "#/db/review";
import { snapshots } from "#/db/schema";
import { changedShotsIn, monthStartOf } from "#/db/usage";
import { NoRecoveryError, claimForRerun } from "./claim";
import { RerunError, rerunShots } from "./rerun";
import { must } from "#/test/must";
import { type Ctx, context, rows, sha, upload } from "./test-builds";
import { RED, shot } from "./test-shots";

/** Partial re-runs (ob 1738): only the errored or picked shots are measured again. */

const white = shot();
const red = shot({ blocks: [{ x: 8, y: 8, w: 16, h: 12, rgb: RED }] });
const names = Array.from({ length: 10 }, (_, i) => `s${i}`);

/** The engine's diff, counting its calls; the first `failing` of them throw. */
function counted(failing = 0) {
  const seen = { calls: 0 };
  const diff: typeof diffPngs = (...args) => {
    seen.calls++;
    if (seen.calls <= failing) throw new Error("PNG does not decode");
    return diffPngs(...args);
  };
  return { seen, diff };
}

/** Main with ten white shots, then a branch build of ten red ones, diffed with `diff`. */
async function tenShots(ctx: Ctx, diff?: typeof diffPngs) {
  await upload(ctx, {
    branch: "main",
    commit: sha(1),
    shots: names.map((name) => ({ name, png: white })),
  });
  return upload(
    ctx,
    {
      branch: "feat/x",
      commit: sha(2),
      mergeBase: sha(1),
      shots: names.map((name) => ({ name, png: red })),
    },
    { diff },
  );
}

const deps = (ctx: Ctx, diff?: typeof diffPngs) => ({ db: ctx.db, blobs: ctx.scoped, diff });

describe("partial re-runs (ob 1738)", () => {
  test("a build with two errored shots of ten re-diffs only those two", async () => {
    const ctx = await context();
    const errored = await tenShots(ctx, counted(2).diff);
    expect(errored.status).toBe("errored");
    expect(errored.error).toMatch(/^2 of 10 shots could not be measured/);
    const failed = (await rows(ctx, errored)).filter((r) => r.diffError !== null);
    expect(failed).toHaveLength(2);
    expect(failed.every((r) => r.diffStatus === null)).toBe(true);

    const { seen, diff } = counted();
    const result = await rerunShots(deps(ctx, diff), errored, null);
    expect(result).toEqual({ status: "changes", error: null, unmeasured: 0 });
    expect(seen.calls).toBe(2);
    const after = await rows(ctx, errored);
    expect(after.map((r) => [r.diffStatus, r.diffError])).toEqual(
      names.map(() => ["changed", null]),
    );
    expect(await getBuild(ctx.db, ctx.projectId, errored.id)).toMatchObject({
      status: "changes",
      error: null,
    });
  });

  test("a build swept before it was finalised is not re-run: its shots are a partial upload (PS-324)", async () => {
    const ctx = await context();
    // Opened and never finalised, then ended by the sweep, as the scheduled job does.
    const id = await createBuild(ctx.db, ctx.projectId, {
      commitSha: sha(3),
      branch: "feat/y",
      mergeBaseSha: sha(1),
      ancestorShas: [],
      prNumber: null,
      brief: null,
    });
    const later = new Date(Date.now() + ABANDONED_AFTER_MS + 60_000);
    await sweepAbandoned(ctx.db, { now: later, limit: 10, projectId: ctx.projectId });
    const swept = await getBuild(ctx.db, ctx.projectId, id);
    expect(swept).toMatchObject({ status: "errored", error: ABANDONED_REASON });
    await expect(rerunShots(deps(ctx), swept, null)).rejects.toThrow(/never finalised/);
  });

  test("a shot that errors again leaves the build errored, naming it", async () => {
    const ctx = await context();
    const errored = await tenShots(ctx, counted(2).diff);
    const result = await rerunShots(deps(ctx, counted(1).diff), errored, null);
    expect(result.status).toBe("errored");
    expect(result.error).toMatch(/^1 of 10 shots could not be measured/);
    expect((await rows(ctx, errored)).filter((r) => r.diffError !== null)).toHaveLength(1);
  });

  test("a picked shot whose re-diff fails keeps its rejection and errors the build", async () => {
    const ctx = await context();
    const build = await tenShots(ctx);
    const first = must((await rows(ctx, build))[0], "shot");
    await reviewSnapshot(ctx.db, {
      projectId: ctx.projectId,
      userId: ctx.userId,
      snapshotId: first.id,
      state: "rejected",
    });
    const failed = await getBuild(ctx.db, ctx.projectId, build.id);
    const result = await rerunShots(deps(ctx, counted(1).diff), failed, first.id);
    expect(result.status).toBe("errored");
    expect((await rows(ctx, build)).find((r) => r.id === first.id)).toMatchObject({
      diffStatus: null,
      reviewState: "rejected",
      reviewedBy: ctx.userId,
    });
  });

  test("usage counts the shots of a build whose re-diff threw, not the count stored before it", async () => {
    const ctx = await context();
    const build = await tenShots(ctx);
    const first = must((await rows(ctx, build))[0], "shot");
    const used = async () =>
      (await changedShotsIn(ctx.db, monthStartOf(build.createdAt), ctx.orgId)).get(ctx.orgId);
    expect((await getBuild(ctx.db, ctx.projectId, build.id)).changedShots).toBe(10);
    expect(await used()).toBe(10);

    const result = await rerunShots(deps(ctx, counted(1).diff), build, first.id);
    expect(result.status).toBe("errored");
    expect((await getBuild(ctx.db, ctx.projectId, build.id)).changedShots).toBeNull();
    expect(await used()).toBe(9);
  });

  test("a picked shot measured the same keeps its review; the others are not measured", async () => {
    const ctx = await context();
    const build = await tenShots(ctx);
    const shots = await rows(ctx, build);
    const first = must(shots[0], "first shot");
    const second = must(shots[1], "second shot");
    const review = { projectId: ctx.projectId, userId: ctx.userId };
    await reviewSnapshot(ctx.db, { ...review, snapshotId: second.id, state: "accepted" });
    await reviewSnapshot(ctx.db, { ...review, snapshotId: first.id, state: "rejected" });
    const failedBuild = await getBuild(ctx.db, ctx.projectId, build.id);
    expect(failedBuild.status).toBe("failed");

    const { seen, diff } = counted();
    const result = await rerunShots(deps(ctx, diff), failedBuild, first.id);
    expect(seen.calls).toBe(1);
    expect(result.status).toBe("failed");
    const after = await rows(ctx, build);
    expect(after.find((r) => r.id === first.id)).toMatchObject({
      reviewState: "rejected",
      reviewedBy: ctx.userId,
    });
    expect(after.find((r) => r.id === second.id)?.reviewState).toBe("accepted");
  });

  test("a picked, accepted shot whose result moved goes back to pending", async () => {
    const ctx = await context();
    const build = await tenShots(ctx);
    const first = must((await rows(ctx, build))[0], "shot");
    const measured = must(first.diffResult, "result");
    await reviewSnapshot(ctx.db, {
      projectId: ctx.projectId,
      userId: ctx.userId,
      snapshotId: first.id,
      state: "accepted",
    });
    // A result the engine would not give these PNGs now: the re-run measures a different one.
    await ctx.db
      .update(snapshots)
      .set({ diffResult: { ...measured, changedPixels: 1 } })
      .where(eq(snapshots.id, first.id));
    const reviewed = await getBuild(ctx.db, ctx.projectId, build.id);

    const result = await rerunShots(deps(ctx), reviewed, first.id);
    expect(result.status).toBe("changes");
    const after = (await rows(ctx, build)).find((r) => r.id === first.id);
    expect(after).toMatchObject({ reviewState: "pending", reviewedBy: null });
  });

  test("a CI-diff project is refused, and nothing is measured", async () => {
    const ctx = await context();
    const errored = await tenShots(ctx, counted(2).diff);
    await setDiffLocation(ctx.db, ctx.userId, ctx.projectId, "ci");
    const { seen, diff } = counted();
    await expect(rerunShots(deps(ctx, diff), errored, null)).rejects.toBeInstanceOf(
      NoRecoveryError,
    );
    expect(seen.calls).toBe(0);
  });

  test("a shot not in the build is refused", async () => {
    const ctx = await context();
    const build = await tenShots(ctx);
    await expect(rerunShots(deps(ctx), build, "nope")).rejects.toBeInstanceOf(RerunError);
  });

  test("a build with nothing errored is refused", async () => {
    const ctx = await context();
    const build = await tenShots(ctx);
    await expect(rerunShots(deps(ctx), build, null)).rejects.toThrow(/nothing errored/);
  });

  test("a build another re-run holds is refused", async () => {
    const ctx = await context();
    const build = await tenShots(ctx);
    // Another reviewer's re-run took it first.
    expect(await claimForRerun(ctx.db, build, new Date())).toBe(true);
    const first = must((await rows(ctx, build))[0], "shot");
    await expect(rerunShots(deps(ctx), build, first.id)).rejects.toThrow(/a diff run holds it/);
  });
});
