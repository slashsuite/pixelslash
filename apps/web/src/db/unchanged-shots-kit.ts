import { and, eq } from "drizzle-orm";
import { type Ctx, context, rows, sha, upload } from "#/diff/test-builds";
import { RED, shot } from "#/diff/test-shots";
import type { Build } from "./builds";
import { snapshots } from "./schema";
import { unchangedShots } from "./schema-unchanged-shots";

/** Row-less unchanged shots for tests: nothing outside tests writes `unchanged_shots` yet. */

const block = { x: 8, y: 8, w: 12, h: 12, rgb: RED };

/**
 * Turn a build's real unchanged shot into the entry that stands for it: the row goes, and an
 * `unchanged_shots` entry on its base takes its place. Returns the entry's id.
 */
export async function collapse(ctx: Ctx, build: Build, name: string): Promise<string> {
  const row = (await rows(ctx, build)).find((r) => r.name === name);
  if (row?.diffStatus !== "unchanged" || !row.baselineSnapshotId)
    throw new Error(`${name} is not an unchanged shot with a base`);
  await ctx.db.delete(snapshots).where(eq(snapshots.id, row.id));
  await ctx.db.insert(unchangedShots).values({
    buildId: build.id,
    name: row.name,
    platform: row.platform,
    browser: row.browser,
    viewport: row.viewport,
    theme: row.theme,
    baselineSnapshotId: row.baselineSnapshotId,
    reviewState: row.reviewState,
    mainBaselineSnapshotId: row.mainBaselineSnapshotId,
    mainDiffStatus: row.mainDiffStatus,
    createdAt: row.createdAt,
  });
  return `${build.id}~${row.baselineSnapshotId}`;
}

/** The entries a build holds. */
export const entriesOf = (ctx: Ctx, build: Build) =>
  ctx.db.select().from(unchangedShots).where(eq(unchangedShots.buildId, build.id));

/** The build's real row of a shot name, if it has one. */
export async function rowOf(ctx: Ctx, build: Build, name: string) {
  const [row] = await ctx.db
    .select()
    .from(snapshots)
    .where(and(eq(snapshots.buildId, build.id), eq(snapshots.name, name)));
  return row;
}

/** A main build of home and about, and a feature build that keeps home and changes about. */
export async function mainThenFeature() {
  const ctx = await context();
  const main = await upload(ctx, {
    branch: "main",
    commit: sha(1),
    shots: [
      { name: "home", png: shot() },
      { name: "about", png: shot() },
    ],
  });
  const feature = await upload(ctx, {
    branch: "feature",
    commit: sha(2),
    mergeBase: sha(1),
    shots: [
      { name: "home", png: shot() },
      { name: "about", png: shot({ blocks: [block] }) },
    ],
  });
  return { ctx, main, feature };
}
