import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { and, eq, isNull, ne } from "drizzle-orm";
import type { BaselineSnapshot } from "#/db/baselines";
import type { Build } from "#/db/builds";
import type { runFields } from "#/db/server-timings";
import type { Db } from "#/db/db";
import { acceptSettledFlakyShots } from "#/db/flaky-main";
import { type DiffLocation, builds, projects, snapshots } from "#/db/schema";
import type { ProcessDeps } from "./process";
import { effectiveDefaultBranch, parentJoin, parentProjects } from "#/db/effective";
import { unchangedShots } from "#/db/schema-unchanged-shots";

/**
 * What a diff run writes on a build as a whole, beside each shot's result: its removed markers, the
 * default branch's auto-accept, an error. Shared by a full run (`processBuild`) and a partial
 * re-run (`rerunShots`, ob 1738).
 */

/** A shot the baseline build had and this one does not: a marker row, so reviewers can see it. */
export async function markRemoved(deps: ProcessDeps, build: Build, removed: BaselineSnapshot[]) {
  await inOrder(removed, async (shot) => {
    await deps.db
      .insert(snapshots)
      .values({
        id: crypto.randomUUID(),
        buildId: build.id,
        name: shot.name,
        platform: shot.platform,
        browser: shot.browser,
        viewport: shot.viewport,
        theme: shot.theme,
        envFingerprint: shot.envFingerprint,
        ignore: shot.ignore,
        imageKey: shot.imageKey,
        baselineKey: shot.imageKey,
        diffStatus: "removed",
      })
      .onConflictDoNothing();
    return true;
  });
}

export type ProjectOfBuild = { defaultBranch: string; diffLocation: DiffLocation };

export async function projectOf(db: Db, build: Pick<Build, "projectId">): Promise<ProjectOfBuild> {
  const [project] = await db
    // A subproject's default branch is its parent's; its diff location is its own.
    .select({ defaultBranch: effectiveDefaultBranch(), diffLocation: projects.diffLocation })
    .from(projects)
    .leftJoin(parentProjects, parentJoin)
    .where(eq(projects.id, build.projectId));
  if (!project) throw new Error("the build's project is gone");
  return project;
}

/**
 * A build on the project's default branch is auto-accepted: there is no reviewer to ask (ob 1559).
 * A flaky shot waits, unless main reproduced its image or a person accepted that image on a pull
 * request (`acceptSettledFlakyShots`): then it is accepted too, so it becomes the baseline.
 */
export async function acceptDefaultBranchBuild(
  db: Db,
  build: Build,
  project: ProjectOfBuild,
): Promise<void> {
  if (build.branch !== project.defaultBranch) return;
  // A flaky shot is not accepted with the rest (ob 1724): under `review` it waits, under `skip` it is left.
  // Nor is a native shot of a stale twin key (PS-297): only a person's accept makes it fresh.
  // A shot already accepted (a re-run of the build) is left as it is: no row written to change nothing.
  await db
    .update(snapshots)
    .set({ reviewState: "accepted", reviewedAt: new Date() })
    .where(
      and(
        eq(snapshots.buildId, build.id),
        isNull(snapshots.flakeId),
        isNull(snapshots.staleOf),
        ne(snapshots.reviewState, "accepted"),
      ),
    );
  // The row-less shots, in one statement. An entry is written accepted on the default branch, so
  // this writes only one held while the build's branch was not yet the default.
  await db
    .update(unchangedShots)
    .set({ reviewState: "accepted", reviewedAt: new Date() })
    .where(and(eq(unchangedShots.buildId, build.id), ne(unchangedShots.reviewState, "accepted")));
  await acceptSettledFlakyShots(db, build);
}

/**
 * Why a run failed, as the build says it. Drizzle wraps a database error in "Failed query: <sql>",
 * which hides what the database said; the cause is added, so a locked database reads as one (PS-228).
 */
function reasonOf(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause = e.cause instanceof Error ? e.cause.message : "";
  return cause && !e.message.includes(cause) ? `${e.message}: ${cause}` : e.message;
}

/**
 * `timings`: the server timings (ob 1792) the end of the run writes with its error, if it has any.
 * `startedAt` is the claim the run holds (`processingStartedAt`): the write lands only on a build
 * still `processing` under that claim, so a run that lost its build to a successor, or whose
 * build already has a verdict, writes nothing (PS-392). Returns the reason it stored, for a reply
 * that must say the same, or null when nothing was written.
 */
export async function markErrored(
  db: Db,
  build: Build,
  e: unknown,
  { startedAt, timings = {} }: { startedAt: Date; timings?: Partial<ReturnType<typeof runFields>> },
): Promise<string | null> {
  const error = reasonOf(e);
  const written = await db
    .update(builds)
    .set({ ...timings, status: "errored", error })
    .where(
      and(
        eq(builds.id, build.id),
        eq(builds.status, "processing"),
        eq(builds.processingStartedAt, startedAt),
      ),
    )
    .returning({ id: builds.id });
  return written.length > 0 ? error : null;
}

/**
 * Drop the removed markers an earlier run wrote; the run writes the ones the baseline calls for.
 * On a branch a rejected one stays, with its reviewer: a rejection outlives every run of its build.
 * Everything else an earlier run stored stays, so a re-run resumes instead of starting over
 * (ob 1645). The uploaded shots are what usage counts and are never touched.
 */
export async function clearMarkers(
  deps: ProcessDeps,
  build: Build,
  project: ProjectOfBuild,
): Promise<void> {
  const onDefault = build.branch === project.defaultBranch;
  await deps.db
    .delete(snapshots)
    .where(
      and(
        eq(snapshots.buildId, build.id),
        eq(snapshots.diffStatus, "removed"),
        onDefault ? undefined : ne(snapshots.reviewState, "rejected"),
      ),
    );
}

/** What a shot compared with nothing holds of a comparison: none of it, its compare time included. */
export const UNCOMPARED = {
  diffStatus: null,
  diffResult: null,
  rebaselineNeeded: false,
  diffKey: null,
  carriedFrom: null,
  measuredBy: null,
  engineVersion: null,
  diffError: null,
  aiReview: null,
  diffMs: null,
} as const;
