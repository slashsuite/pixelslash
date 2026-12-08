import { and, eq, exists, inArray, or } from "drizzle-orm";
import { decidedOf } from "./approved-earlier";
import type { Decision } from "./carried";
import { chunk } from "./chunks";
import type { Db } from "./db";
import { maskedMatch, matchColumns } from "./masked-match";
import { REVIEWABLE, whileReviewable } from "./reviewable";
import { builds, snapshots } from "./schema";

async function readShot(db: Db, projectId: string, id: string) {
  const [row] = await db
    .select({
      ...matchColumns(snapshots),
      id: snapshots.id,
      buildId: snapshots.buildId,
      reviewState: snapshots.reviewState,
      carriedFrom: snapshots.carriedFrom,
      baselineSnapshotId: snapshots.baselineSnapshotId,
      branch: builds.branch,
    })
    .from(snapshots)
    .innerJoin(builds, eq(builds.id, snapshots.buildId))
    .where(and(eq(snapshots.id, id), eq(builds.projectId, projectId)));
  return row;
}

type Shot = NonNullable<Awaited<ReturnType<typeof readShot>>>;

/** The root of the undecided group `shot`'s baseline is in; null when there is none on its branch. */
async function rootBehind(db: Db, projectId: string, shot: Shot): Promise<string | null> {
  if (shot.baselineSnapshotId === null) return null;
  const behind = await readShot(db, projectId, shot.baselineSnapshotId);
  if (behind?.branch !== shot.branch || behind.reviewState !== "pending") return null;
  if (behind.carriedFrom !== null) {
    // A root retention deleted still names its group.
    const root = await readShot(db, projectId, behind.carriedFrom);
    const stops = root && (root.branch !== shot.branch || root.reviewState === "accepted");
    return stops ? null : behind.carriedFrom;
  }
  // An accept further back covers it, as it would a later build's shot with its pixels.
  const build = { id: shot.buildId, projectId, branch: shot.branch };
  const decided = await decidedOf(db, build, [{ id: shot.id, baselineSnapshotId: behind.id }]);
  return decided.has(shot.id) ? null : behind.id;
}

/**
 * The roots of the groups behind a shot's own (`root`), when that root is a masked match
 * (`maskedMatch`), one that matches main included. An accept never crosses such a match, but a rejection does:
 * the older shot's ignore area would hide the rejected part from any branch that picks it. Each
 * masked match in a row is crossed, back to a root that is none. An accepted shot ends it, and so
 * does another branch's or one with no row.
 */
async function rootsBehind(db: Db, projectId: string, root: string): Promise<string[]> {
  const seen = new Set([root]);
  const step = async (id: string): Promise<void> => {
    const shot = await readShot(db, projectId, id);
    if (!shot || (shot.carriedFrom ?? id) !== id || !maskedMatch(shot)) return;
    const next = await rootBehind(db, projectId, shot);
    if (next === null || seen.has(next)) return;
    seen.add(next);
    await step(next);
  };
  await step(root);
  return [...seen].slice(1);
}

/**
 * The statements that reject the undecided shots of the groups behind `root`'s, for the batch that
 * writes the decision on a shot of `buildId`: they write nothing once that build is not reviewable.
 * Only reviewable builds' shots move, as in `decideGroup`.
 */
export async function rejectBehind(
  db: Db,
  at: { projectId: string; buildId: string; root: string },
  decision: Decision,
) {
  const roots = await rootsBehind(db, at.projectId, at.root);
  const reviewable = db
    .select({ id: builds.id })
    .from(builds)
    .where(and(eq(builds.projectId, at.projectId), inArray(builds.status, REVIEWABLE)));
  // Each root binds twice, beside the decision and the two builds' terms.
  return chunk(roots, 10, 2).map((part) =>
    db
      .update(snapshots)
      .set(decision)
      .where(
        and(
          or(inArray(snapshots.id, part), inArray(snapshots.carriedFrom, part)),
          eq(snapshots.reviewState, "pending"),
          inArray(snapshots.buildId, reviewable),
          exists(whileReviewable(db, at.buildId)),
        ),
      )
      .returning({ buildId: snapshots.buildId }),
  );
}
