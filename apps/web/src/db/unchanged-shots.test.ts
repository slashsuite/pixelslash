import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { context, rows, sha, upload, uploadLegacy } from "#/diff/test-builds";
import { shot } from "#/diff/test-shots";
import { DAY_MS } from "#/lib/retention";
import { orgSweepBlobs } from "#/storage/blobs";
import { must } from "#/test/must";
import { countBuilds } from "./build-counts";
import { sweepRetention } from "./retention";
import { buildView } from "./review";
import { builds, snapshots } from "./schema";
import { unchangedShots } from "./schema-unchanged-shots";
import { materialise } from "./unchanged-shots";
import { collapse, entriesOf, mainThenFeature, rowOf } from "./unchanged-shots-kit";
import { refreshBuildStatus } from "./verdict";

/** A build's changed and unchanged shots, counted off its rows alone. */
async function tally(ctx: Awaited<ReturnType<typeof mainThenFeature>>["ctx"], buildId: string) {
  const read = await ctx.db.select().from(snapshots).where(eq(snapshots.buildId, buildId));
  const count = (status: string) => read.filter((r) => r.diffStatus === status).length;
  return { changed: count("changed"), unchanged: count("unchanged") };
}

const shotsOf = async (...args: Parameters<typeof buildView>) =>
  (await buildView(...args)).snapshots.map((s) => `${s.name}:${s.diffStatus}:${s.reviewState}`);

describe("reading shots through build_shots", () => {
  test("with real rows only, the review, the counts and the verdict read the rows", async () => {
    const { ctx, feature } = await mainThenFeature();
    const view = await buildView(ctx.db, ctx.projectId, feature.id);
    expect(view.snapshots.map((s) => s.id).toSorted()).toEqual(
      (await rows(ctx, feature)).map((r) => r.id).toSorted(),
    );
    expect(await shotsOf(ctx.db, ctx.projectId, feature.id)).toEqual([
      "about:changed:pending",
      "home:unchanged:pending",
    ]);
    const read = await tally(ctx, feature.id);
    expect(read).toEqual({ changed: 1, unchanged: 1 });
    expect((await countBuilds(ctx.db, [feature.id])).get(feature.id)).toMatchObject(read);
    expect(await refreshBuildStatus(ctx.db, feature.id)).toBe("changes");
  });

  test("an entry reads as the shot it stands for: in the review, the counts and the verdict", async () => {
    const { ctx, main, feature } = await mainThenFeature();
    // What the rows alone say, before the row becomes an entry.
    const counts = await countBuilds(ctx.db, [feature.id]);
    const read = await tally(ctx, feature.id);
    expect(counts.get(feature.id)).toMatchObject(read);
    const verdict = await refreshBuildStatus(ctx.db, feature.id);
    const id = await collapse(ctx, feature, "home");
    expect(await rowOf(ctx, feature, "home")).toBeUndefined();
    const view = await buildView(ctx.db, ctx.projectId, feature.id);
    expect(await shotsOf(ctx.db, ctx.projectId, feature.id)).toEqual([
      "about:changed:pending",
      "home:unchanged:pending",
    ]);
    const home = must(view.snapshots.find((s) => s.name === "home"));
    const base = must(await rowOf(ctx, main, "home"));
    expect(home).toMatchObject({ id, imageKey: base.imageKey });
    // The result a measure of the same bytes stores, so the page says so rather than "not compared".
    expect(home.diffResult).toMatchObject({
      settledBy: "identical-bytes",
      changedPixels: 0,
      sizeChanged: false,
      width: must(base.imageSize).width,
      height: must(base.imageSize).height,
    });
    expect(await tally(ctx, feature.id)).toEqual({ ...read, unchanged: read.unchanged - 1 });
    expect(await countBuilds(ctx.db, [feature.id])).toEqual(counts);
    expect(await refreshBuildStatus(ctx.db, feature.id)).toBe(verdict);
  });

  test("a build whose shot is an entry still holds it: the next build without it has it removed", async () => {
    const { ctx, feature } = await mainThenFeature();
    await collapse(ctx, feature, "home");
    const next = await upload(ctx, {
      branch: "feature",
      commit: sha(3),
      mergeBase: sha(1),
      ancestors: [sha(2)],
      shots: [{ name: "about", png: shot() }],
    });
    expect(await shotsOf(ctx.db, ctx.projectId, next.id)).toContain("home:removed:pending");
  });
});

describe("materialise", () => {
  test("an entry's id becomes one real row with this build's identity, and the entry goes", async () => {
    const { ctx, main, feature } = await mainThenFeature();
    const id = await collapse(ctx, feature, "home");
    const before = (await rows(ctx, feature)).length;
    const real = await materialise(ctx.db, id);
    expect(real).not.toBe(id);
    expect(real).not.toContain("~");
    const row = must(await rowOf(ctx, feature, "home"));
    const base = must(await rowOf(ctx, main, "home"));
    expect(row).toMatchObject({
      id: real,
      buildId: feature.id,
      name: "home",
      diffStatus: "unchanged",
      reviewState: "pending",
      baselineSnapshotId: base.id,
      imageKey: base.imageKey,
    });
    expect((await rows(ctx, feature)).length).toBe(before + 1);
    expect(await entriesOf(ctx, feature)).toEqual([]);
    // Asked again (a second writer on the same entry), the same row comes back and none is added.
    expect(await materialise(ctx.db, id)).toBe(real);
    expect((await rows(ctx, feature)).length).toBe(before + 1);
  });

  test("an id with a base that is not the entry's names nothing, and nothing is written", async () => {
    const { ctx, main, feature } = await mainThenFeature();
    // main's about is no base of any entry: the feature's about is a changed row of its own.
    const about = must(await rowOf(ctx, main, "about"));
    const second = await upload(ctx, {
      branch: "main",
      commit: sha(4),
      ancestors: [sha(1)],
      shots: [{ name: "about", png: shot() }],
    });
    const foreign = must(await rowOf(ctx, second, "about"));
    expect(foreign.id).not.toBe(about.id);
    const before = await rows(ctx, feature);
    const id = `${feature.id}~${foreign.id}`;
    expect(await materialise(ctx.db, id)).toBe(id);
    expect(await rows(ctx, feature)).toEqual(before);
  });

  test("a real id comes back as it is, and nothing is written", async () => {
    const { ctx, feature } = await mainThenFeature();
    const before = await rows(ctx, feature);
    const about = must(before.find((r) => r.name === "about"));
    expect(await materialise(ctx.db, about.id)).toBe(about.id);
    expect(await rows(ctx, feature)).toEqual(before);
  });
});

/** A build of one white home shot. */
const homeOn = (branch: string, n: number) => ({
  branch,
  commit: sha(n),
  shots: [{ name: "home", png: shot() }],
});

describe("retention", () => {
  test("a base row only an entry reads is not swept with its build", async () => {
    const now = new Date("2026-10-28T12:00:00Z");
    const ctx = await context();
    const old = await uploadLegacy(ctx, {
      branch: "feature",
      commit: sha(2),
      shots: [{ name: "home", png: shot() }],
    });
    const fresh = await uploadLegacy(ctx, {
      branch: "feature",
      commit: sha(3),
      ancestors: [sha(2)],
      shots: [{ name: "home", png: shot() }],
    });
    await collapse(ctx, fresh, "home");
    await ctx.db
      .update(builds)
      .set({ createdAt: new Date(now.getTime() - 40 * DAY_MS) })
      .where(eq(builds.id, old.id));
    const { plan } = await sweepRetention(
      ctx.db,
      (orgId) => orgSweepBlobs(ctx.blobs.store, orgId),
      {
        days: 30,
        now,
        dryRun: true,
      },
    );
    expect(plan.expired).toEqual([]);
    expect(plan.keptReferenced).toContain(old.id);
    expect(await ctx.db.select().from(snapshots).where(eq(snapshots.buildId, old.id))).toHaveLength(
      1,
    );
  });

  test("a row only an entry's main baseline reads is not swept with its build", async () => {
    const now = new Date("2026-10-28T12:00:00Z");
    const ctx = await context();
    const old = await uploadLegacy(ctx, homeOn("old", 2));
    const base = await uploadLegacy(ctx, homeOn("base", 3));
    const fresh = await uploadLegacy(ctx, { ...homeOn("base", 4), ancestors: [sha(3)] });
    await collapse(ctx, fresh, "home");
    // The entry's base is `base`'s row; only its main baseline names `old`'s.
    const oldHome = must(await rowOf(ctx, old, "home"));
    await ctx.db
      .update(unchangedShots)
      .set({ mainBaselineSnapshotId: oldHome.id, mainDiffStatus: "unchanged" })
      .where(eq(unchangedShots.buildId, fresh.id));
    await ctx.db
      .update(builds)
      .set({ createdAt: new Date(now.getTime() - 40 * DAY_MS) })
      .where(eq(builds.id, old.id));
    const { plan } = await sweepRetention(
      ctx.db,
      (orgId) => orgSweepBlobs(ctx.blobs.store, orgId),
      { days: 30, now, dryRun: true },
    );
    expect(plan.expired).toEqual([]);
    expect(plan.keptReferenced).toEqual([old.id]);
    expect(must((await entriesOf(ctx, fresh))[0]).baselineSnapshotId).toBe(
      must(await rowOf(ctx, base, "home")).id,
    );
  });
});
