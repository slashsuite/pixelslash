import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { acceptDefaultBranchBuild, projectOf } from "#/diff/build-writes";
import { sha, upload } from "#/diff/test-builds";
import { shot } from "#/diff/test-shots";
import { addBoxAndRediff } from "#/diff/ignore-box";
import { saveAndRediff } from "#/diff/override";
import { rerunShots } from "#/diff/rerun";
import { must } from "#/test/must";
import { getBuild } from "./builds";
import { flagSnapshot, snapshotFlags } from "./flags";
import { markFlaky } from "./flakes";
import { shotTarget } from "./overrides";
import { decideAll, decideShot } from "./review";
import { unchangedShots } from "./schema-unchanged-shots";
import { collapse, entriesOf, mainThenFeature, rowOf } from "./unchanged-shots-kit";

/** Each writer, given an entry's id, writes a real row of the build's shot, never the base. */

async function entry() {
  const { ctx, main, feature } = await mainThenFeature();
  const id = await collapse(ctx, feature, "home");
  const base = must(await rowOf(ctx, main, "home"));
  const at = { userId: ctx.userId, projectId: ctx.projectId, snapshotId: id };
  const deps = { db: ctx.db, blobs: ctx.scoped };
  /** The build's own home row, now real, and the base untouched. */
  const written = async () => {
    expect(await entriesOf(ctx, feature)).toEqual([]);
    expect(await rowOf(ctx, main, "home")).toEqual(base);
    return must(await rowOf(ctx, feature, "home"), "home's row");
  };
  return { ctx, main, feature, id, at, deps, written };
}

describe("a writer given an entry's id", () => {
  test("a decision is written to the shot's new row, whose id comes back", async () => {
    const { ctx, at, written } = await entry();
    const decided = await decideShot(ctx.db, { ...at, state: "rejected" });
    const row = await written();
    expect(decided.snapshotId).toBe(row.id);
    expect(row).toMatchObject({ reviewState: "rejected", reviewedBy: ctx.userId });
  });

  test("accept all accepts an entry in place, with no row", async () => {
    const { ctx, feature } = await entry();
    await decideAll(ctx.db, {
      userId: ctx.userId,
      projectId: ctx.projectId,
      buildId: feature.id,
    });
    const [held] = await entriesOf(ctx, feature);
    expect(held).toMatchObject({ reviewState: "accepted", reviewedBy: ctx.userId });
    expect(held?.reviewedAt).toBeInstanceOf(Date);
    expect(await rowOf(ctx, feature, "home")).toBeUndefined();
  });

  test("the default branch's accept accepts an entry in place, with no row", async () => {
    const { ctx, main } = await mainThenFeature();
    const next = await upload(ctx, {
      branch: "main",
      commit: sha(3),
      ancestors: [sha(1)],
      shots: [
        { name: "home", png: shot() },
        { name: "about", png: shot() },
      ],
    });
    await collapse(ctx, next, "home");
    await ctx.db
      .update(unchangedShots)
      .set({ reviewState: "pending", reviewedAt: null })
      .where(eq(unchangedShots.buildId, next.id));
    await acceptDefaultBranchBuild(ctx.db, next, await projectOf(ctx.db, next));
    const [held] = await entriesOf(ctx, next);
    expect(held).toMatchObject({
      reviewState: "accepted",
      baselineSnapshotId: (await rowOf(ctx, main, "home"))?.id,
    });
    expect(held?.reviewedAt).toBeInstanceOf(Date);
    expect(await rowOf(ctx, next, "home")).toBeUndefined();
  });

  test("a flag is on the shot's new row", async () => {
    const { ctx, at, written } = await entry();
    await flagSnapshot(ctx.db, { ...at, kind: "false_positive", note: null, rect: null });
    const row = await written();
    expect(await snapshotFlags(ctx.db, { ...at, snapshotId: row.id })).toHaveLength(1);
  });

  test("a flaky mark labels the shot's new row", async () => {
    const { ctx, at, written } = await entry();
    const { flakeId } = await markFlaky(ctx.db, { ...at, note: null });
    expect((await written()).flakeId).toBe(flakeId);
  });

  test("an ignore box re-diffs the shot on a new row", async () => {
    const { ctx, feature, id, deps, written } = await entry();
    const saved = await addBoxAndRediff(deps, {
      userId: ctx.userId,
      build: feature,
      target: await shotTarget(ctx.db, feature.id, id, "test"),
      rect: { x: 0, y: 0, width: 4, height: 4 },
    });
    expect(saved.rediffed).toBe(1);
    expect((await written()).diffStatus).toBe("unchanged");
  });

  test("an override re-diffs the shot on a new row", async () => {
    const { ctx, feature, deps, written } = await entry();
    const saved = await saveAndRediff(deps, {
      userId: ctx.userId,
      build: feature,
      target: { name: "home", variant: null },
      options: { threshold: 0.2 },
    });
    expect(saved.rediffed).toBe(1);
    expect((await written()).diffStatus).toBe("unchanged");
  });

  test("a re-run measures the shot on a new row", async () => {
    const { ctx, feature, id, deps, written } = await entry();
    const result = await rerunShots(deps, feature, id);
    expect(result.error).toBeNull();
    expect((await written()).diffStatus).toBe("unchanged");
    expect((await getBuild(ctx.db, ctx.projectId, feature.id)).status).toBe("changes");
  });

  test("a re-run of another build given the entry's id refuses it and writes nothing", async () => {
    const { ctx, main, feature, id, deps } = await entry();
    await expect(rerunShots(deps, main, id)).rejects.toThrow(/is not in this build/);
    expect(await entriesOf(ctx, feature)).toHaveLength(1);
    expect(await rowOf(ctx, feature, "home")).toBeUndefined();
  });
});
