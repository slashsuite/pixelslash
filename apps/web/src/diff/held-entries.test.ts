import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { type Build, BuildFinalisedError, finaliseBuild, getBuild, putSnapshot } from "#/db/builds";
import { putHeldSnapshots } from "#/db/held-snapshots";
import type { UploadHooks } from "#/db/image-deletes";
import { sha256Bytes } from "#/lib/crypto";
import { buildView } from "#/db/review";
import { builds, snapshots } from "#/db/schema";
import { unchangedShots } from "#/db/schema-unchanged-shots";
import { must } from "#/test/must";
import { rerunShots } from "./rerun";
import {
  type Ctx,
  type Shot,
  context,
  diffFinalised,
  finalised,
  inputOf,
  open,
  sha,
  upload,
} from "./test-builds";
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

/** A feature build off main's first build, open for uploads, and what home is sent as. */
async function homeRace() {
  const { ctx } = await mainOf();
  const feature = await open(ctx, {
    branch: "feature",
    commit: sha(2),
    mergeBase: sha(1),
    shots: [],
  });
  const input = inputOf(held("home"));
  const hold = async () => {
    await putHeldSnapshots({ db: ctx.db }, feature, [
      { input, sha256: await sha256Bytes(white.buffer) },
    ]);
  };
  const put = async (hooks: UploadHooks = {}) => {
    await putSnapshot({ db: ctx.db, blobs: ctx.scoped, hooks }, feature, {
      input,
      png: red.buffer,
      flake: null,
      metrics: null,
    });
  };
  /** Finalised as one shot and diffed: home is listed once, as the PUT's red. */
  const settles = async () => {
    const done = await diffFinalised(ctx, await finaliseBuild(ctx.db, feature, 1));
    expect(done.status).toBe("changes");
    expect(await listed(ctx, done)).toEqual(["about:removed", "home:changed"]);
  };
  return { ctx, feature, input, hold, put, settles };
}

describe("a held shot and a PUT of the same key", () => {
  test("a PUT between the batch's decision and its write takes the key: listed once, and the finalise succeeds", async () => {
    const { ctx, feature, input, put, settles } = await homeRace();
    const sent = [{ input, sha256: await sha256Bytes(white.buffer) }];
    await putHeldSnapshots({ db: ctx.db, hooks: { beforeEntries: () => put() } }, feature, sent);
    expect(await entries(ctx, feature)).toEqual([]);
    await settles();
  });

  test("a PUT of a key that shares only the name keeps the batch's entry", async () => {
    const { ctx, feature, input } = await homeRace();
    const dark = async () => {
      await putSnapshot({ db: ctx.db, blobs: ctx.scoped }, feature, {
        input: { ...input, theme: "dark" },
        png: red.buffer,
        flake: null,
        metrics: null,
      });
    };
    const sent = [{ input, sha256: await sha256Bytes(white.buffer) }];
    const hooks = { beforeEntries: dark };
    expect((await putHeldSnapshots({ db: ctx.db, hooks }, feature, sent)).stored).toBe(1);
    expect((await entries(ctx, feature)).map((e) => [e.name, e.theme])).toEqual([
      ["home", "light"],
    ]);
    expect((await rowsOf(ctx, feature)).map((r) => [r.name, r.theme])).toEqual([["home", "dark"]]);
  });

  test("a finalise between the batch's decision and its entries refuses the batch", async () => {
    const { ctx, feature, input } = await homeRace();
    const finalise = async () => {
      await ctx.db.update(builds).set({ status: "processing" }).where(eq(builds.id, feature.id));
    };
    const sent = [{ input, sha256: await sha256Bytes(white.buffer) }];
    await expect(
      putHeldSnapshots({ db: ctx.db, hooks: { beforeEntries: finalise } }, feature, sent),
    ).rejects.toBeInstanceOf(BuildFinalisedError);
    expect(await entries(ctx, feature)).toEqual([]);
  });

  test("a batch's entry written before a PUT's row is dropped by the PUT", async () => {
    const { ctx, feature, hold, put, settles } = await homeRace();
    await put({ beforeRow: hold });
    expect(await entries(ctx, feature)).toEqual([]);
    await settles();
  });

  test("a finalise between a PUT's row and its drop still loses the entry", async () => {
    const { ctx, feature, hold, put } = await homeRace();
    await hold();
    expect(await entries(ctx, feature)).toHaveLength(1);
    const finalise = async () => {
      // The row and the entry are one shot: a build still missing another is not closed.
      await expect(finaliseBuild(ctx.db, feature, 2)).rejects.toThrow("holds 1 snapshots");
      await finaliseBuild(ctx.db, feature, 1);
    };
    await put({ beforeDrop: finalise });
    expect(await entries(ctx, feature)).toEqual([]);
    const done = await diffFinalised(ctx, await getBuild(ctx.db, ctx.projectId, feature.id));
    expect(await listed(ctx, done)).toEqual(["about:removed", "home:changed"]);
  });

  test("a batch sent to a build finalised since its check keeps the entry a re-sent key would drop", async () => {
    const { ctx } = await mainOf();
    const feature = await open(ctx, {
      branch: "feature",
      commit: sha(2),
      mergeBase: sha(1),
      shots: [held("home")],
    });
    expect(await entries(ctx, feature)).toHaveLength(1);
    await finaliseBuild(ctx.db, feature, 1);
    // `feature` is the build as read before the finalise: still uploading. The key sent again
    // with an ignore area takes a row, and its entry is dropped only once that row is written.
    const ignore = [{ x: 0, y: 0, width: 4, height: 4 }];
    const sent = [
      { input: inputOf(held("home", white, { ignore })), sha256: await sha256Bytes(white.buffer) },
    ];
    await expect(putHeldSnapshots({ db: ctx.db }, feature, sent)).rejects.toBeInstanceOf(
      BuildFinalisedError,
    );
    expect(await entries(ctx, feature)).toHaveLength(1);
    expect(await rowsOf(ctx, feature)).toEqual([]);
  });
});
