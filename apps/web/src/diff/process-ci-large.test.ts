import { ENGINE_VERSION, measureShot } from "@slashsuite/pixelslash-engine/ci-diff";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { inArray } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { createBuild, finaliseBuild, getBuild, putSnapshot } from "#/db/builds";
import { setDiffLocation } from "#/db/orgs";
import { snapshots } from "#/db/schema";
import type { BlobStore } from "#/storage/blobs";
import { processBuild } from "./process";
import { type Ctx, context, inputOf, rows, sha, upload } from "./test-builds";
import { noDiff } from "./test-ci";
import { RED, shot } from "./test-shots";

/**
 * A CI project's build where most shots changed: the server only checks what the CLI measured, so
 * finalising it reads no baseline from storage, however many shots it has.
 */

const white = shot();
const red = shot({ blocks: [{ x: 8, y: 8, w: 16, h: 12, rgb: RED }] });
const names = (n: number) => Array.from({ length: n }, (_, i) => `page-${i}`);

/** The store with every read of an image counted; `stream` stands in for what a read returns. */
function counted(scoped: BlobStore, stream?: (key: string) => ReadableStream) {
  const reads: string[] = [];
  const blobs: BlobStore = {
    put: (key, body, type) => scoped.put(key, body, type),
    has: (key) => scoped.has(key),
    delete: (key) => scoped.delete(key),
    get: async (key) => {
      reads.push(key);
      return stream ? stream(key) : scoped.get(key);
    },
  };
  return { blobs, reads };
}

/**
 * Main with `n` white pages, then a branch where every page is red, measured as the CLI does.
 * `baselineId` is the baseline each result names: main's own page unless a test says otherwise.
 */
async function largeChange(n: number, baselineId = (base: { id: string }) => base.id) {
  const ctx: Ctx = await context();
  await setDiffLocation(ctx.db, ctx.userId, ctx.projectId, "ci");
  await upload(
    ctx,
    { branch: "main", commit: sha(1), shots: names(n).map((name) => ({ name, png: white })) },
    { diff: noDiff },
  );
  const main = await ctx.db.select().from(snapshots);
  expect(main).toHaveLength(n);
  // Every page is the same pair, so the CLI's one measure stands for each, against its own baseline.
  const pick = {
    baseline: { id: "x", image_url: "http://x/x", ignore: [], fingerprint: null },
    carry: null,
    accepted: null,
  };
  const [measured] = await measureShot({ diff: {}, ignore: [] }, Buffer.from(red), pick, async () =>
    Buffer.from(white),
  );
  if (!measured) throw new Error("nothing measured");
  const id = await createBuild(ctx.db, ctx.projectId, {
    commitSha: sha(2),
    branch: "feat/x",
    mergeBaseSha: sha(1),
    ancestorShas: [],
    prNumber: null,
    brief: null,
  });
  const build = await getBuild(ctx.db, ctx.projectId, id);
  await inOrder(main, async (base) => {
    const { status, diffResult, mask } = measured;
    await putSnapshot({ db: ctx.db, blobs: ctx.scoped }, build, {
      input: inputOf({ name: base.name, png: red }),
      png: red.slice().buffer,
      ci: {
        engineVersion: ENGINE_VERSION,
        image: { width: 64, height: 48 },
        results: [
          { baselineId: baselineId(base), status, diffResult, mask: Uint8Array.from(mask).buffer },
        ],
      },
    });
    return true;
  });
  return { ctx, main, done: await finaliseBuild(ctx.db, build, n) };
}

describe("a CI build where most shots changed", () => {
  test(
    "756 changed shots are measured without reading a baseline from storage",
    { timeout: 120_000 },
    async () => {
      const { ctx, done } = await largeChange(756);
      const { blobs, reads } = counted(ctx.scoped);
      const result = await processBuild({ db: ctx.db, blobs, diff: noDiff }, done);
      expect(result).toMatchObject({ status: "changes", error: null, unmeasured: 0 });
      const shots = await rows(ctx, done);
      expect(shots).toHaveLength(756);
      expect(new Set(shots.map((s) => `${s.diffStatus} ${s.measuredBy}`))).toEqual(
        new Set(["changed ci"]),
      );
      expect(reads).toEqual([]);
    },
  );

  test("a baseline stored without its size has only its header read", async () => {
    const { ctx, main, done } = await largeChange(3);
    // A shot uploaded before sizes were recorded.
    await ctx.db
      .update(snapshots)
      .set({ imageSize: null })
      .where(
        inArray(
          snapshots.id,
          main.map((s) => s.id),
        ),
      );
    // A stream that gives the header, then fails: a read of the whole image would throw.
    const header = new Uint8Array(white.slice(0, 24));
    const { blobs, reads } = counted(
      ctx.scoped,
      () =>
        new ReadableStream({
          start: (controller) => controller.enqueue(header),
          pull: () => {
            throw new Error("read past the header");
          },
        }),
    );
    const result = await processBuild({ db: ctx.db, blobs, diff: noDiff }, done);
    expect(result).toMatchObject({ status: "changes", error: null });
    expect(reads.toSorted()).toEqual(main.map((s) => s.imageKey).toSorted());
  });
  test("a build longer than one run's budget stops with its results kept and resumes", async () => {
    const { ctx, done } = await largeChange(5);
    // A CI run writes no image, so the fake clock moves 5 s at every reading: the budget reads it
    // when it starts and around each shot, so two shots fit in its 25 s.
    let t = 0;
    const now = () => (t += 5_000);
    const deps = { db: ctx.db, blobs: ctx.scoped, diff: noDiff, now };
    const first = await processBuild(deps, done);
    expect(first).toMatchObject({ status: "errored", unmeasured: 3 });
    expect(first.error).toMatch(/^diff ceiling: measured 2 of 5 shots/);
    const kept = (await rows(ctx, done)).filter((s) => s.diffStatus !== null);
    expect(kept).toHaveLength(2);

    // The CLI finalises again while shots are left: each run checks only the rest.
    const second = await processBuild(deps, await getBuild(ctx.db, ctx.projectId, done.id));
    expect(second).toMatchObject({ status: "errored", unmeasured: 1 });
    const last = await processBuild(deps, await getBuild(ctx.db, ctx.projectId, done.id));
    expect(last).toMatchObject({ status: "changes", error: null, unmeasured: 0 });
    const shots = await rows(ctx, done);
    expect(new Set(shots.map((s) => `${s.diffStatus} ${s.measuredBy}`))).toEqual(
      new Set(["changed ci"]),
    );
  });
  test("shots refused before a ceiling are not checked again, and the build ends naming them", async () => {
    // Every result names a baseline the server did not pick, so every shot is refused.
    const { ctx, done } = await largeChange(5, () => "not-the-pick");
    let t = 0;
    const deps = { db: ctx.db, blobs: ctx.scoped, diff: noDiff, now: () => (t += 5_000) };
    const again = () => getBuild(ctx.db, ctx.projectId, done.id);
    const first = await processBuild(deps, done);
    expect(first).toMatchObject({ status: "errored", unmeasured: 3 });
    // A resume moves past the shots already refused rather than checking them again.
    expect(await processBuild(deps, await again())).toMatchObject({ unmeasured: 1 });
    const last = await processBuild(deps, await again());
    expect(last).toMatchObject({ status: "errored", unmeasured: 0 });
    expect(last.error).toMatch(/^this project diffs in CI and 5 of 5 shots have no usable result/);
  });
});
