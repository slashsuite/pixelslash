import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import type { Build } from "#/db/builds";
import { buildView } from "#/db/review";
import { builds, snapshots } from "#/db/schema";
import { unchangedShots } from "#/db/schema-unchanged-shots";
import { must } from "#/test/must";
import { rerunShots } from "./rerun";
import { type Ctx, type Shot, context, diffFinalised, finalised, sha, upload } from "./test-builds";
import { RED, shot } from "./test-shots";

/**
 * Unchanged shots sent by hash are held as `unchanged_shots` entries, not rows (`heldBase`), and
 * each entry is read again against the picks at the finalise (`shotsToMeasure`).
 */

const white = shot();
const red = shot({ blocks: [{ x: 8, y: 8, w: 16, h: 12, rgb: RED }] });
const held = (name: string, png = white, more: Partial<Shot> = {}): Shot => ({
  name,
  png,
  held: true,
  ...more,
});

const entries = (ctx: Ctx, build: Build) =>
  ctx.db.select().from(unchangedShots).where(eq(unchangedShots.buildId, build.id));
const rowsOf = (ctx: Ctx, build: Build) =>
  ctx.db.select().from(snapshots).where(eq(snapshots.buildId, build.id));
const rowOf = async (ctx: Ctx, build: Build, name: string) =>
  (await rowsOf(ctx, build)).find((r) => r.name === name);
/** The build's shots as its page lists them, `name:diff status`. */
const listed = async (ctx: Ctx, build: Build) =>
  (await buildView(ctx.db, ctx.projectId, build.id)).snapshots
    .map((s) => `${s.name}:${s.diffStatus}`)
    .toSorted();

/** Main's first build of home and about, both white. */
async function mainOf() {
  const ctx = await context();
  const shots = [
    { name: "home", png: white },
    { name: "about", png: white },
  ];
  const main = await upload(ctx, { branch: "main", commit: sha(1), shots });
  return { ctx, main };
}

describe("a shot sent by hash", () => {
  test("that is its pick over again is an entry; one that differs in any field is a row", async () => {
    const { ctx, main } = await mainOf();
    const feature = await upload(ctx, {
      branch: "feature",
      commit: sha(2),
      mergeBase: sha(1),
      shots: [
        held("home"),
        held("about", white, { ignore: [{ x: 0, y: 0, width: 4, height: 4 }] }),
      ],
    });
    expect((await entries(ctx, feature)).map((e) => e.name)).toEqual(["home"]);
    const home = must(await rowOf(ctx, main, "home"));
    expect(await entries(ctx, feature)).toMatchObject([
      { baselineSnapshotId: home.id, mainBaselineSnapshotId: home.id, mainDiffStatus: "unchanged" },
    ]);
    expect((await rowsOf(ctx, feature)).map((r) => r.name)).toEqual(["about"]);
    expect(await listed(ctx, feature)).toEqual(["about:unchanged", "home:unchanged"]);
  });

  test("whose pick carries an open change is a row, so the change is carried", async () => {
    const { ctx } = await mainOf();
    const branch = { branch: "feature", mergeBase: sha(1) };
    const first = await upload(ctx, {
      ...branch,
      commit: sha(2),
      shots: [{ name: "home", png: red }],
    });
    expect(first.status).toBe("changes");
    const next = await upload(ctx, {
      ...branch,
      commit: sha(3),
      ancestors: [sha(2)],
      shots: [held("home", red)],
    });
    expect(await entries(ctx, next)).toEqual([]);
    expect(must(await rowOf(ctx, next, "home")).carriedFrom).not.toBeNull();
    expect(next.status).toBe("changes");
  });

  test("on the default branch is accepted as it is written", async () => {
    const { ctx } = await mainOf();
    const next = await upload(ctx, {
      branch: "main",
      commit: sha(2),
      ancestors: [sha(1)],
      shots: [held("home"), held("about")],
    });
    expect(next.status).toBe("passed");
    expect(await rowsOf(ctx, next)).toEqual([]);
    const written = await entries(ctx, next);
    expect(written.map((e) => e.reviewState)).toEqual(["accepted", "accepted"]);
    expect(written.every((e) => e.reviewedAt !== null)).toBe(true);
  });
});

/**
 * A pick moves between an upload and its finalise when a build in reach gets its verdict meanwhile:
 * main's build of commit 2, finalised but not yet measured while the next build is sent.
 */
async function mainPending(shots: Shot[]) {
  const { ctx, main } = await mainOf();
  const pending = await finalised(ctx, {
    branch: "main",
    commit: sha(2),
    ancestors: [sha(1)],
    shots,
  });
  return { ctx, main, measure: () => diffFinalised(ctx, pending), pending };
}

describe("an entry at its build's finalise", () => {
  test("whose pick is the same writes nothing; one whose pick moved to other pixels becomes a row", async () => {
    const { ctx, main, measure } = await mainPending([{ name: "home", png: red }, held("about")]);
    const feature = await finalised(ctx, {
      branch: "feature",
      commit: sha(3),
      mergeBase: sha(2),
      ancestors: [sha(1)],
      shots: [held("home"), held("about")],
    });
    expect(await entries(ctx, feature)).toHaveLength(2);
    expect((await measure()).status).toBe("passed");
    const done = await diffFinalised(ctx, feature);
    expect(done.status).toBe("changes");
    const about = must(await rowOf(ctx, main, "about"));
    expect(await entries(ctx, feature)).toMatchObject([
      { name: "about", baselineSnapshotId: about.id },
    ]);
    expect(must(await rowOf(ctx, feature, "home"))).toMatchObject({
      diffStatus: "changed",
      mainDiffStatus: "changed",
    });
    expect(await listed(ctx, feature)).toEqual(["about:unchanged", "home:changed"]);
  });

  test("whose pick moved to the same pixels is moved onto it, in place", async () => {
    const { ctx, measure, pending } = await mainPending([
      { name: "home", png: white },
      { name: "about", png: white },
    ]);
    const next = await finalised(ctx, {
      branch: "main",
      commit: sha(3),
      ancestors: [sha(2), sha(1)],
      shots: [held("home"), held("about")],
    });
    expect(await entries(ctx, next)).toHaveLength(2);
    expect((await measure()).status).toBe("passed");
    const done = await diffFinalised(ctx, next);
    expect(done.status).toBe("passed");
    expect(await rowsOf(ctx, next)).toEqual([]);
    const bases = new Map((await rowsOf(ctx, pending)).map((r) => [r.name, r.id]));
    expect(new Map((await entries(ctx, next)).map((e) => [e.name, e.baselineSnapshotId]))).toEqual(
      bases,
    );
  });
});

test("a re-run of an errored build that holds entries marks none removed and lists none twice", async () => {
  const { ctx } = await mainOf();
  const feature = await upload(ctx, {
    branch: "feature",
    commit: sha(2),
    mergeBase: sha(1),
    shots: [held("home"), { name: "about", png: red }],
  });
  expect(await entries(ctx, feature)).toHaveLength(1);
  // As a run that stopped would leave it: finalised, then errored.
  await ctx.db
    .update(builds)
    .set({ status: "errored", error: "the diff stopped", processingStartedAt: new Date() })
    .where(eq(builds.id, feature.id));
  const errored = must((await ctx.db.select().from(builds).where(eq(builds.id, feature.id)))[0]);
  const result = await rerunShots({ db: ctx.db, blobs: ctx.scoped }, errored, null);
  expect(result.error).toBeNull();
  expect(await listed(ctx, feature)).toEqual(["about:changed", "home:unchanged"]);
});

test("a re-diff of one shot of a build that holds entries lists none twice", async () => {
  const { ctx } = await mainOf();
  const feature = await upload(ctx, {
    branch: "feature",
    commit: sha(2),
    mergeBase: sha(1),
    shots: [held("home"), { name: "about", png: red }],
  });
  expect(await entries(ctx, feature)).toHaveLength(1);
  const about = must(await rowOf(ctx, feature, "about"));
  const result = await rerunShots({ db: ctx.db, blobs: ctx.scoped }, feature, about.id);
  expect(result.error).toBeNull();
  expect(await listed(ctx, feature)).toEqual(["about:changed", "home:unchanged"]);
});
