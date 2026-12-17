import { timeIf, type PartTimer } from "#/server/server-timing";
import { visibleProject } from "./project-read";
import { shotById } from "./unchanged-shots";
import { and, eq } from "drizzle-orm";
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
  timer?: PartTimer,
) {
  const buildId = build.id;
  const shots = () =>
    timeIf(timer, "buildView.shots", async () => {
      const rows = await db
        .select(viewColumns())
        .from(buildShots)
        .leftJoin(users, eq(users.id, buildShots.reviewedBy))
        .where(eq(buildShots.buildId, buildId));
      timer?.count?.("shots", rows.length);
      return rows;
    });
  const approvals = () =>
    timeIf(timer, "buildView.approvedEarlier", () =>
      approvedEarlier(db, build, comparison?.defaultBranch, timer),
    );
  const roots = () => timeIf(timer, "buildView.carriedRoots", () => carriedRoots(db, buildId));
  // Commit review already fans out over builds. Only a single comparison has all three slots.
  return comparison
    ? await readThree(shots(), approvals(), roots())
    : ([await shots(), await approvals(), await roots()] as const);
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
    .innerJoin(members, eq(members.orgId, projects.orgId))
    .where(
      and(
        visibleProject(userId, input.projectId),
        eq(builds.id, input.buildId),
        shotById(input.snapshotId),
      ),
    );
  return row;
}
