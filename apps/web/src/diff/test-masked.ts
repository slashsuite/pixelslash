import { type Build, getBuild } from "#/db/builds";
import { reviewSnapshot } from "#/db/review";
import { type Ctx, type Shot, context, onlyShot, sha, upload } from "./test-builds";
import { RED, shot } from "./test-shots";

/** Builds whose 64x48 shots match only through an ignore area another shot declares. Tests only. */

export const white = shot();
export const blocks = (...xs: number[]) =>
  shot({ blocks: xs.map((x) => ({ x, y: 20, w: 6, h: 6, rgb: RED })) });
export const everywhere = [{ x: 0, y: 0, width: 64, height: 48 }];
/** Runs past the right edge, so the engine clips it. */
export const rightHalf = [{ x: 32, y: 0, width: 64, height: 48 }];

export const now = (ctx: Ctx, build: Build) => getBuild(ctx.db, ctx.projectId, build.id);
export const decide = async (ctx: Ctx, build: Build, state: "accepted" | "rejected") =>
  reviewSnapshot(ctx.db, {
    projectId: ctx.projectId,
    userId: ctx.userId,
    snapshotId: (await onlyShot(ctx, build)).id,
    state,
  });

/** Main holds the page twice, the older shot with an ignore area over all of it, the newer with none. */
export async function onMain() {
  const ctx = await context();
  const one = { branch: "main", commit: sha(1), shots: [{ png: white, ignore: everywhere }] };
  await upload(ctx, one);
  const two = { branch: "main", commit: sha(2), ancestors: [sha(1)], shots: [{ png: white }] };
  return { ctx, newer: await upload(ctx, two) };
}

/** A build of `feat/x` on main's newer commit. */
export const onBranch = (ctx: Ctx, commit: number, sent: Shot) =>
  upload(ctx, {
    branch: "feat/x",
    commit: sha(commit),
    mergeBase: sha(2),
    ancestors: [sha(1)],
    shots: [sent],
  });
