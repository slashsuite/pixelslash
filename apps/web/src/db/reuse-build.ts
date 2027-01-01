import { type SQL, and, count, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { type NewBuild } from "./builds";
import type { Db } from "./db";
import { heldShot, notSkippedFlaky } from "./markers";
import { builds } from "./schema";
import { arrival } from "./schema-columns";
import { buildShots, unchangedShots } from "./schema-unchanged-shots";
import { NATIVE } from "./stale";
import { decidedNow } from "./verdict";

/** What a build gives the default branch: every shot a baseline pick would take from it. */
const baselineShots = (buildId: string): SQL | undefined =>
  and(eq(buildShots.buildId, buildId), heldShot(buildShots), notSkippedFlaky(buildShots));

/**
 * The newest build of the project at `commitSha`, or why it cannot stand for another commit: it has
 * not passed, it holds no shot (a skipped run), or it holds one that needs a row of its own
 * (`heldBase`'s rule: a native shot, or one whose image has no stored size).
 */
async function reusable(
  db: Db,
  projectId: string,
  commitSha: string,
): Promise<{ source: string } | { refused: string }> {
  const at = commitSha.slice(0, 7);
  const [source] = await db
    .select({ id: builds.id, status: builds.status })
    .from(builds)
    .where(and(eq(builds.projectId, projectId), eq(builds.commitSha, commitSha)))
    .orderBy(desc(builds.createdAt), desc(builds.id))
    .limit(1);
  if (!source) return { refused: `no build at ${at} to reuse` };
  if (source.status !== "passed")
    return { refused: `the build at ${at} is ${source.status}: only a passed build is reused` };
  const needsRow = or(inArray(buildShots.platform, [...NATIVE]), isNull(buildShots.imageSize));
  const [shots] = await db
    .select({ held: count(), needsRow: sql<number>`coalesce(sum(${needsRow}), 0)` })
    .from(buildShots)
    .where(baselineShots(source.id));
  if (!shots?.held) return { refused: `the build at ${at} holds no shots to reuse` };
  if (shots.needsRow > 0)
    return { refused: `the build at ${at} holds native or unsized shots, which are not reused` };
  return { source: source.id };
}

/**
 * A `passed` build of the default branch made from the one that already passed at `commitSha`, a
 * commit with the same files (the client checks the trees): its shots are that build's, held as
 * `unchanged_shots` entries, so the merged commit is a baseline with nothing captured or sent.
 * Entries point at real rows, which retention then keeps with the build that owns them.
 */
export async function reuseBuild(
  db: Db,
  projectId: string,
  input: NewBuild,
  commitSha: string,
): Promise<{ id: string } | { refused: string }> {
  const found = await reusable(db, projectId, commitSha);
  if ("refused" in found) return found;
  const id = crypto.randomUUID();
  const now = Date.now();
  await db.batch([
    db.insert(builds).values({
      id,
      projectId,
      ...input,
      status: "passed",
      createdAt: arrival(),
      decidedAt: decidedNow(projectId),
      changedShots: 0,
    }),
    db.insert(unchangedShots).select(
      db
        .select({
          buildId: sql<string>`${id}`.as("build_id"),
          name: buildShots.name,
          platform: buildShots.platform,
          browser: buildShots.browser,
          viewport: buildShots.viewport,
          theme: buildShots.theme,
          baselineSnapshotId: buildShots.sourceId,
          reviewState: sql<"accepted">`'accepted'`.as("review_state"),
          reviewedBy: sql<null>`null`.as("reviewed_by"),
          reviewedAt: sql<Date>`${now}`.as("reviewed_at"),
          mainBaselineSnapshotId: sql<null>`null`.as("main_baseline_snapshot_id"),
          mainDiffStatus: sql<null>`null`.as("main_diff_status"),
          createdAt: sql<Date>`${now}`.as("created_at"),
        })
        .from(buildShots)
        .where(baselineShots(found.source)),
    ),
  ]);
  return { id };
}
