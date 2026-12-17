import { shotById } from "./unchanged-shots";
import { and, eq, isNull } from "drizzle-orm";
import { buildShots } from "./schema-unchanged-shots";
import { builds, users, projects, members, orgs } from "./schema";
import { cacheHit } from "./cache-hit";
import { approvedEarlier } from "./approved-earlier";
import { carriedRoots } from "./carried";
import { readThree } from "./read-group";
import type { Db } from "./db";

/** The columns of each shot the build page draws, the reviewer's login among them. */
function viewColumns() {
  return {
    id: buildShots.id,
    name: buildShots.name,
    platform: buildShots.platform,
    browser: buildShots.browser,
    envFingerprint: buildShots.envFingerprint,
    viewport: buildShots.viewport,
    theme: buildShots.theme,
    tags: buildShots.tags,
    diffStatus: buildShots.diffStatus,
    reviewState: buildShots.reviewState,
    reviewedAt: buildShots.reviewedAt,
    reviewer: users.login,
    diffOptions: buildShots.diffOptions,
    resolvedDiff: buildShots.resolvedDiff,
    ignore: buildShots.ignore,
    imageKey: buildShots.imageKey,
    imageSize: buildShots.imageSize,
    metricsKey: buildShots.metricsKey,
    baselineKey: buildShots.baselineKey,
    diffKey: buildShots.diffKey,
    diffResult: buildShots.diffResult,
    rebaselineNeeded: buildShots.rebaselineNeeded,
    carriedFrom: buildShots.carriedFrom,
    staleOf: buildShots.staleOf,
    measuredBy: buildShots.measuredBy,
    engineVersion: buildShots.engineVersion,
    diffMs: buildShots.diffMs,
    cacheHit: cacheHit(buildShots),
    diffError: buildShots.diffError,
    flakeId: buildShots.flakeId,
    flakyPolicy: buildShots.flakyPolicy,
    mainBaselineKey: buildShots.mainBaselineKey,
    mainDiffStatus: buildShots.mainDiffStatus,
    mainDiffResult: buildShots.mainDiffResult,
    changeNote: buildShots.changeNote,
    composition: buildShots.composition,
    a11y: buildShots.a11y,
    baselineSnapshotId: buildShots.baselineSnapshotId,
    aiReview: buildShots.aiReview,
    aiQueuedAt: buildShots.aiQueuedAt,
    aiError: buildShots.aiError,
    createdAt: buildShots.createdAt,
  };
}

export async function reviewReads(
  db: Db,
  build: typeof builds.$inferSelect,
  comparison?: { defaultBranch: string },
) {
  const buildId = build.id;
  const shots = db
    .select(viewColumns())
    .from(buildShots)
    .leftJoin(users, eq(users.id, buildShots.reviewedBy))
    .where(eq(buildShots.buildId, buildId));
  // Commit review already fans out over builds. Only a single comparison has all three slots.
  return comparison
    ? await readThree(
        shots,
        approvedEarlier(db, build, comparison.defaultBranch),
        carriedRoots(db, buildId),
      )
    : ([await shots, await approvedEarlier(db, build), await carriedRoots(db, buildId)] as const);
}

// Resolve membership and the exact displayed shot together, without loading the build's other shots.
export async function visibleMetrics(
  db: Db,
  userId: string,
  input: { projectId: string; buildId: string; snapshotId: string },
) {
  const [row] = await db
    .select({ orgId: orgs.id, key: buildShots.metricsKey })
    .from(buildShots)
    .innerJoin(builds, eq(builds.id, buildShots.buildId))
    .innerJoin(projects, eq(projects.id, builds.projectId))
    .innerJoin(orgs, eq(orgs.id, projects.orgId))
    .innerJoin(members, eq(members.orgId, orgs.id))
    .where(
      and(
        eq(members.userId, userId),
        isNull(orgs.deletedAt),
        eq(projects.id, input.projectId),
        eq(builds.id, input.buildId),
        shotById(input.snapshotId),
      ),
    );
  return row;
}
