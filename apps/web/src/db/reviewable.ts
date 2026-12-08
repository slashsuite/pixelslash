import { and, eq, inArray } from "drizzle-orm";
import { type Db, NotFoundError } from "./db";
import { type BuildStatus, builds, type DiffStatus, type ReviewState } from "./schema";
import { buildShots } from "./schema-unchanged-shots";
import { shotById } from "./unchanged-shots";

/** A build still uploading, processing or errored has no verdict to review. */
export class NotReviewableError extends Error {
  constructor(status: string) {
    super(`build is ${status}: only a diffed build can be reviewed`);
    this.name = "NotReviewableError";
  }
}

/** The statuses a build is reviewed at. */
export const REVIEWABLE: BuildStatus[] = ["changes", "passed"];

/**
 * The build's id while it is reviewable, for a decision's own write: a re-diff can claim the build
 * after its status was read, and it alone writes the reviews from then on.
 */
export const whileReviewable = (db: Db, buildId: string) =>
  db
    .select({ id: builds.id })
    .from(builds)
    .where(and(eq(builds.id, buildId), inArray(builds.status, REVIEWABLE)));

export const statusOfBuild = (db: Db, buildId: string) =>
  db.select({ status: builds.status }).from(builds).where(eq(builds.id, buildId));

export async function reviewableBuildId(
  db: Db,
  projectId: string,
  buildId: string,
): Promise<string> {
  const [row] = await db
    .select({ id: builds.id, status: builds.status })
    .from(builds)
    .where(and(eq(builds.id, buildId), eq(builds.projectId, projectId)));
  if (!row) throw new NotFoundError("build");
  if (!REVIEWABLE.includes(row.status)) throw new NotReviewableError(row.status);
  return row.id;
}

type ReviewableShot = {
  buildId: string;
  carriedFrom: string | null;
  diffStatus: DiffStatus | null;
  reviewState: ReviewState;
  reviewedBy: string | null;
};

export async function reviewableSnapshot(
  db: Db,
  projectId: string,
  snapshotId: string,
): Promise<ReviewableShot> {
  const [row] = await db
    .select({
      buildId: buildShots.buildId,
      carriedFrom: buildShots.carriedFrom,
      diffStatus: buildShots.diffStatus,
      reviewState: buildShots.reviewState,
      reviewedBy: buildShots.reviewedBy,
      status: builds.status,
    })
    .from(buildShots)
    .innerJoin(builds, eq(builds.id, buildShots.buildId))
    .where(and(shotById(snapshotId), eq(builds.projectId, projectId)));
  if (!row) throw new NotFoundError("snapshot");
  if (!REVIEWABLE.includes(row.status)) throw new NotReviewableError(row.status);
  return row;
}
