import { eq, inArray } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { countBuilds } from "#/db/build-counts";
import { snapshots } from "#/db/schema";
import { type Shot, context, onlyShot, sha, upload } from "./test-builds";
import { begin, branch, ciProject, noDiff, run, send as finish } from "./test-ci";
import { RED, shot } from "./test-shots";

/**
 * A branch shot that would carry an undecided change and also matches the accepted image carries
 * nothing: the change it would wait on is no longer in it (a flake of a superseded head).
 */

const white = shot();
/** The smallest block the engine calls a change. */
const flake = shot({ blocks: [{ x: 8, y: 8, w: 2, h: 2, rgb: RED }] });
/** Half of it: a speck away from `flake` and from `white`, so unchanged against both. */
const between = shot({ blocks: [{ x: 8, y: 8, w: 2, h: 1, rgb: RED }] });

/** `flake` in other bytes: one far pixel a shade off white. */
const nearFlake = shot({
  blocks: [
    { x: 8, y: 8, w: 2, h: 2, rgb: RED },
    { x: 40, y: 40, w: 1, h: 1, rgb: [254, 254, 254] },
  ],
});

const onBranch = (commit: number, sent: Shot) => ({
  branch: "feat/x",
  commit: sha(commit),
  mergeBase: sha(1),
  shots: [sent],
});

/** Main holds `white`, and the branch an undecided `flake`. */
async function openChange() {
  const ctx = await context();
  const main = await upload(ctx, { branch: "main", commit: sha(1), shots: [{ png: white }] });
  const open = await upload(ctx, onBranch(2, { png: flake }));
  expect(open.status).toBe("changes");
  return { ctx, mainShot: await onlyShot(ctx, main), openShot: await onlyShot(ctx, open) };
}

describe("a shot that would carry an undecided change", () => {
  test("carries nothing when it also matches the accepted image, and its build passes", async () => {
    const { ctx, mainShot } = await openChange();
    const next = await upload(ctx, onBranch(3, { png: between }));
    expect(await onlyShot(ctx, next)).toMatchObject({
      diffStatus: "unchanged",
      baselineSnapshotId: mainShot.id,
      baselineKey: mainShot.imageKey,
      carriedFrom: null,
    });
    expect(next.status).toBe("passed");
    expect((await countBuilds(ctx.db, [next.id])).get(next.id)).toMatchObject({ toReview: 0 });
  });

  test("is shown again, against the accepted image, when the change comes back", async () => {
    const { ctx, mainShot } = await openChange();
    await upload(ctx, onBranch(3, { png: between }));
    const again = await upload(ctx, onBranch(4, { png: flake }));
    expect(await onlyShot(ctx, again)).toMatchObject({
      diffStatus: "changed",
      baselineSnapshotId: mainShot.id,
      carriedFrom: null,
    });
    expect(again.status).toBe("changes");
    // Near that change without its bytes, and near the shot that passed, but not near main's.
    const near = await upload(ctx, onBranch(5, { png: nearFlake }));
    expect(await onlyShot(ctx, near)).toMatchObject({
      carriedFrom: (await onlyShot(ctx, again)).id,
    });
    expect(near.status).toBe("changes");
  });

  test("still carries when its bytes are the open shot's", async () => {
    const { ctx, openShot } = await openChange();
    const next = await upload(ctx, onBranch(3, { png: flake }));
    expect(await onlyShot(ctx, next)).toMatchObject({
      diffStatus: "unchanged",
      baselineSnapshotId: openShot.id,
      carriedFrom: openShot.id,
    });
    expect(next.status).toBe("changes");
  });

  test("keeps the open shot's measured result on equal bytes, whatever its own options would say", async () => {
    const { ctx, openShot } = await openChange();
    // Ignored here, the block would also be unchanged against main.
    const ignore = [{ x: 0, y: 0, width: 32, height: 32 }];
    const next = await upload(ctx, onBranch(3, { png: flake, ignore }));
    expect(await onlyShot(ctx, next)).toMatchObject({ carriedFrom: openShot.id });
  });

  test("still carries when there is no accepted image", async () => {
    const { ctx, mainShot, openShot } = await openChange();
    await ctx.db.delete(snapshots).where(eq(snapshots.id, mainShot.id));
    const next = await upload(ctx, onBranch(3, { png: between }));
    expect(await onlyShot(ctx, next)).toMatchObject({ carriedFrom: openShot.id });
    expect(next.status).toBe("changes");
  });

  test("still carries when the accepted image came from another environment", async () => {
    const { ctx, mainShot, openShot } = await openChange();
    await ctx.db
      .update(snapshots)
      .set({ envFingerprint: "another" })
      .where(eq(snapshots.id, mainShot.id));
    const next = await upload(ctx, onBranch(3, { png: between }));
    expect(await onlyShot(ctx, next)).toMatchObject({ carriedFrom: openShot.id });
  });

  test("follows the same rule in a project that diffs in CI", async () => {
    const held = await ciProject();
    const deps = { ...held.deps, diff: noDiff };
    const send = (spec: Parameters<typeof run>[2]) => run(held, held.acme.token, spec, deps);
    const main = await send({ branch: "main", commit: sha(1), png: white });
    const open = await send(branch(2, flake));
    const repeat = await send(branch(3, flake));
    expect(repeat.row).toMatchObject({ diffStatus: "unchanged", carriedFrom: open.row.id });
    const next = await send(branch(4, between));
    expect(next.row).toMatchObject({
      diffStatus: "unchanged",
      baselineSnapshotId: main.row.id,
      carriedFrom: null,
    });
    expect(next.build?.status).toBe("passed");
    // The change is back, and within the threshold of the shot that just passed.
    const again = await send(branch(5, flake));
    expect(again.row).toMatchObject({ diffStatus: "changed", baselineSnapshotId: main.row.id });
    expect(again.build?.status).toBe("changes");
  });

  test("an older near match does not stand in for the accepted image", async () => {
    const held = await ciProject();
    const go = (spec: Parameters<typeof run>[2]) => run(held, held.acme.token, spec);
    await go({ branch: "main", commit: sha(1), png: white });
    await go(branch(2, between));
    await go(branch(3, white));
    expect((await go(branch(4, flake))).build?.status).toBe("changes");
    expect((await go(branch(5, nearFlake))).build?.status).toBe("changes");
  });

  test("a decision made during an upload does not move its baseline", async () => {
    const held = await ciProject();
    const go = (spec: Parameters<typeof run>[2]) => run(held, held.acme.token, spec);
    await go({ branch: "main", commit: sha(1), png: white });
    const open = await go(branch(2, flake));
    const back = await go(branch(3, between));
    const begun = await begin(held, held.acme.token, branch(4, white));
    // An accept of a whole build marks its unchanged shots too.
    await held.db
      .update(snapshots)
      .set({ reviewState: "accepted", reviewedBy: held.acme.user.id })
      .where(inArray(snapshots.id, [open.row.id, back.row.id]));
    expect((await finish(begun)).build?.status).toBe("passed");
  });
});
