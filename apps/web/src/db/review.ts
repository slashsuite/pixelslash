import type { A11yDiff } from "@slashsuite/pixelslash-engine/a11y-entry";
import type { Composition } from "@slashsuite/pixelslash-engine/composition-entry";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { and, eq, ne } from "drizzle-orm";
import { nextToReviewId } from "#/lib/build-tabs";
import { SNAPSHOT_GROUPS, reviewGroupOf } from "#/lib/snapshot-groups";
import { STALE_FAILURE, explaining } from "#/ai/explain-pending";
import { type ApprovedEarlier, approvedEarlier } from "./approved-earlier";
import { cacheHit } from "./cache-hit";
import { notSkippedFlaky } from "./markers";
import { a11yDiffsOf } from "./review-a11y";
import { type Verdict, VERDICT_STATUSES, refreshBuildStatus, verdictOf } from "./verdict";
import { carriedRootBuilds, decideGroup, groupOfShot, groupsOfBuild } from "./carried";
import { type Db, NotFoundError } from "./db";
import { getProject } from "./orgs";
import {
  type AiReview,
  type BuildStatus,
  type DiffLocation,
  type DiffOptions,
  type DiffResult,
  type DiffStatus,
  type FlakyPolicy,
  type IgnoreRect,
  type ReviewState,
  builds,
  snapshots,
  users,
} from "./schema";
import { buildShots, unchangedShots } from "./schema-unchanged-shots";
import { materialise, shotById } from "./unchanged-shots";

/** The builds a decision moved besides the decided one: one that is not at a verdict is left as it is. */
async function refreshBuilds(db: Db, buildIds: string[]): Promise<void> {
  await inOrder(buildIds, async (buildId) => {
    await refreshBuildStatus(db, buildId);
    return true;
  });
}

/** The decided build's verdict. A build that left its verdict since the decision began is not reviewable. */
async function refreshDecided(db: Db, buildId: string): Promise<Verdict> {
  const verdict = await refreshBuildStatus(db, buildId);
  if (verdict !== null) return verdict;
  const [row] = await db
    .select({ status: builds.status })
    .from(builds)
    .where(eq(builds.id, buildId));
  throw new NotReviewableError(row?.status ?? "missing");
}

/** A decision's outcome: the decided build, its verdict, and every build whose status it refreshed. */
export type Decided = { buildId: string; verdict: Verdict; buildIds: string[] };

/** A build still uploading, processing or errored has no verdict to review. */
export class NotReviewableError extends Error {
  constructor(status: string) {
    super(`build is ${status}: only a diffed build can be reviewed`);
    this.name = "NotReviewableError";
  }
}

export type SnapshotView = {
  id: string;
  name: string;
  platform: string;
  browser: string;
  /** The device pixel ratio of a native shot (PS-293), from its fingerprint; null for web. */
  scale: number | null;
  viewport: string;
  theme: string;
  tags: string[];
  diffStatus: DiffStatus | null;
  reviewState: ReviewState;
  /** The reviewer's GitHub login, when someone accepted or rejected it. */
  reviewedBy: string | null;
  reviewedAt: Date | null;
  diffOptions: DiffOptions;
  /** What the server diff measured with, and where each value came from (ob 1495). */
  resolvedDiff: (typeof snapshots.$inferSelect)["resolvedDiff"];
  ignore: IgnoreRect[];
  imageKey: string;
  /** The head image's stored size, read from its PNG on upload; null on an older row. */
  imageSize: { width: number; height: number } | null;
  /** The layout metrics blob (PS-294), when the shot came with one. */
  metricsKey: string | null;
  baselineKey: string | null;
  diffKey: string | null;
  diffResult: DiffResult | null;
  rebaselineNeeded: boolean;
  /**
   * The shot whose open change this one carries (ob 1712): it is identical to the branch's previous
   * shot, which still waits for a decision. With the build that holds it, for a link.
   */
  carriedFrom: string | null;
  /** The build that holds `carriedFrom`; null when that shot is gone. */
  carriedFromBuild: string | null;
  /** The web shot whose accepted change made this native shot stale (PS-297); it waits for a reviewer. */
  staleOf: string | null;
  /** Set on an unchanged shot whose difference from the default branch was accepted on an earlier build of this branch. */
  approvedEarlier: ApprovedEarlier | null;
  /** Where the diff ran (ob 1727): the CI job's CLI or this server; null until measured. */
  measuredBy: DiffLocation | null;
  /** The engine that measured it; null until measured. */
  engineVersion: string | null;
  /** The server's compare time for it (PS-233); read through `compareMsOf`, which drops a stale one. */
  diffMs: number | null;
  /** Its bytes matched its baseline, so no compare ran (PS-336). */
  cacheHit: boolean;
  /** Why the shot could not be measured, when it could not. */
  diffError: string | null;
  /** The flaky shot it is labelled with (ob 1724): detected on upload, open for its key, or marked. */
  flakeId: string | null;
  /** The flaky policy its config sent; null is `review`. */
  flakyPolicy: FlakyPolicy | null;
  /** Against main (ob 1723): null status is not measured against main (see the schema). */
  mainBaselineKey: string | null;
  mainDiffStatus: DiffStatus | null;
  mainDiffResult: DiffResult | null;
  /** The change in words, from the judge; null when nothing described it. */
  changeNote: string | null;
  /** A composition-only project's gaps and special cases (ob 1850); null for any other project. */
  composition: Composition | null;
  /**
   * The scan against the baseline's, split into new and already there. `off` when this shot was
   * not scanned, `unbaselined` when the baseline was not (or there is none), so nothing is called new.
   */
  a11yDiff: A11yDiff;
  /** The project model's label and sentence per changed region (ob 1473); null when none was given. */
  aiReview: AiReview | null;
  /** Queued for the model and not yet answered (ob 1875). */
  aiPending: boolean;
  /** Why the model has no explanation for it, when it tried and failed (ob 1875). */
  aiError: string | null;
  createdAt: Date;
};

export type BuildView = {
  build: typeof builds.$inferSelect;
  /** Ordered as the review walks them: changed, new, removed, unchanged, re-baseline, unmeasured. */
  snapshots: SnapshotView[];
  /** The build's summary is waiting on its shots' explanations (ob 1875). */
  summaryPending: boolean;
};

type Ordered = Parameters<typeof reviewGroupOf>[0] &
  Pick<SnapshotView, "name" | "platform" | "browser" | "viewport" | "theme">;

/** The build page's order: by group, then by the shot's identity. */
export function inReviewOrder(a: Ordered, b: Ordered): number {
  return (
    SNAPSHOT_GROUPS.indexOf(reviewGroupOf(a)) - SNAPSHOT_GROUPS.indexOf(reviewGroupOf(b)) ||
    a.name.localeCompare(b.name) ||
    a.platform.localeCompare(b.platform) ||
    a.browser.localeCompare(b.browser) ||
    a.viewport.localeCompare(b.viewport) ||
    a.theme.localeCompare(b.theme)
  );
}

/** The device pixel ratio a native upload's fingerprint recorded (PS-293); null for web and for anything unreadable. */
export function scaleOf(fingerprint: string): number | null {
  try {
    const parsed: unknown = JSON.parse(fingerprint);
    const scale =
      typeof parsed === "object" && parsed !== null && "scale" in parsed ? parsed.scale : undefined;
    const n = typeof scale === "string" ? Number(scale) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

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

/**
 * One build and its shots, scoped to the project: another project's build is the same 404 as a
 * missing one. Only the fields the screens draw are selected; blobs are not read here.
 */
export async function buildView(db: Db, projectId: string, buildId: string): Promise<BuildView> {
  const [build] = await db
    .select()
    .from(builds)
    .where(and(eq(builds.id, buildId), eq(builds.projectId, projectId)));
  if (!build) throw new NotFoundError("build");
  const rows = await db
    .select(viewColumns())
    .from(buildShots)
    .leftJoin(users, eq(users.id, buildShots.reviewedBy))
    .where(eq(buildShots.buildId, buildId));
  const approved = await approvedEarlier(db, build);
  const roots = await carriedRootBuilds(db, buildId);
  const a11yDiffs = await a11yDiffsOf(db, rows);
  const now = Date.now();
  const ordered = rows
    .map(
      ({
        reviewer,
        aiQueuedAt,
        a11y: _scan,
        baselineSnapshotId: _baseline,
        envFingerprint,
        ...row
      }) =>
        Object.assign(row, {
          scale: scaleOf(envFingerprint),
          a11yDiff: a11yDiffs.get(row.id) ?? { state: "off" as const },
          aiPending: explaining(aiQueuedAt, now),
          // Queued so long ago that its consumer died: named, not left explaining.
          aiError:
            row.aiError ?? (aiQueuedAt && !explaining(aiQueuedAt, now) ? STALE_FAILURE : null),
          reviewedBy: reviewer,
          carriedFromBuild: (row.carriedFrom && roots.get(row.carriedFrom)) ?? null,
          approvedEarlier: approved.get(row.id) ?? null,
        }),
    )
    .toSorted(inReviewOrder);
  return { build, snapshots: ordered, summaryPending: explaining(build.aiSummaryQueuedAt, now) };
}

async function reviewableBuildId(db: Db, projectId: string, buildId: string): Promise<string> {
  const [row] = await db
    .select({ id: builds.id, status: builds.status })
    .from(builds)
    .where(and(eq(builds.id, buildId), eq(builds.projectId, projectId)));
  if (!row) throw new NotFoundError("build");
  if (row.status !== "changes" && row.status !== "passed") throw new NotReviewableError(row.status);
  return row.id;
}

async function reviewableSnapshot(
  db: Db,
  projectId: string,
  snapshotId: string,
): Promise<{ buildId: string; carriedFrom: string | null }> {
  const [row] = await db
    .select({
      buildId: buildShots.buildId,
      carriedFrom: buildShots.carriedFrom,
      status: builds.status,
    })
    .from(buildShots)
    .innerJoin(builds, eq(builds.id, buildShots.buildId))
    .where(and(shotById(snapshotId), eq(builds.projectId, projectId)));
  if (!row) throw new NotFoundError("snapshot");
  if (row.status !== "changes" && row.status !== "passed") throw new NotReviewableError(row.status);
  return row;
}

type ShotDecision = {
  projectId: string;
  snapshotId: string;
  state: "accepted" | "rejected";
  userId: string;
};

/** Record one reviewer's decision on one shot and move the build to its verdict. */
export async function reviewSnapshot(db: Db, input: ShotDecision): Promise<Verdict> {
  return (await decideShot(db, input)).verdict;
}

/**
 * `reviewSnapshot`, also naming the builds it moved: the carried shots' builds as well (PS-23).
 * Only a member of the project's org may decide; anyone else gets the not-found of a missing project.
 */
export async function decideShot(
  db: Db,
  input: ShotDecision,
): Promise<Decided & { snapshotId: string }> {
  await getProject(db, input.userId, input.projectId);
  const shot = await reviewableSnapshot(db, input.projectId, input.snapshotId);
  // A row-less shot gets its row here, so the decision (and who made it) is written to it.
  const snapshotId = await materialise(db, input.snapshotId);
  const decision = { reviewState: input.state, reviewedBy: input.userId, reviewedAt: new Date() };
  await db.update(snapshots).set(decision).where(eq(snapshots.id, snapshotId));
  const group = groupOfShot(shot.carriedFrom ?? snapshotId);
  const moved = await decideGroup(db, input.projectId, group, decision);
  await refreshBuilds(db, moved);
  const verdict = await refreshDecided(db, shot.buildId);
  return { buildId: shot.buildId, snapshotId, verdict, buildIds: [shot.buildId, ...moved] };
}

/**
 * What the reviewer needs once a decision on `snapshotId` is written: the build's status as it is
 * now (another reviewer's reject may have failed it since) and the next shot still awaiting a
 * decision, both read after the write, so the client moves on without a second round trip.
 */
export async function afterDecision(
  db: Db,
  input: { projectId: string; buildId: string; snapshotId: string },
): Promise<{ buildStatus: BuildStatus; nextToReviewId: string | null }> {
  const { build, snapshots: shots } = await buildView(db, input.projectId, input.buildId);
  // A build at a verdict takes it from the same shots the next one is picked from, so the two
  // cannot disagree: another reviewer's reject shows once its shot is written, before its build
  // status is refreshed. A build that left its verdict (a re-run) keeps that status.
  const atVerdict = VERDICT_STATUSES.some((status) => status === build.status);
  return {
    buildStatus: atVerdict ? verdictOf(shots) : build.status,
    nextToReviewId: nextToReviewId(shots, input.snapshotId),
  };
}

/**
 * Accept every shot of the build, recording who and when. A rejection is never undone: a
 * rejected build is not reviewable at all, so accepting cannot mask it; the build stays failed
 * until a new build arrives. The acceptance reaches the other builds' shots that carry the same
 * change (`decideGroup`).
 */
export async function acceptAllSnapshots(db: Db, input: BuildDecision): Promise<Verdict> {
  return (await decideAll(db, input)).verdict;
}

type BuildDecision = { projectId: string; buildId: string; userId: string };

/**
 * `acceptAllSnapshots`, also naming the builds it moved (PS-23). Only a member of the project's
 * org may decide; anyone else gets the not-found of a missing project.
 */
export async function decideAll(db: Db, input: BuildDecision): Promise<Decided> {
  await getProject(db, input.userId, input.projectId);
  const buildId = await reviewableBuildId(db, input.projectId, input.buildId);
  const decision = {
    reviewState: "accepted",
    reviewedBy: input.userId,
    reviewedAt: new Date(),
  } as const;
  await db
    .update(snapshots)
    .set(decision)
    // A skipped flaky shot is never accepted in bulk (ob 1724): its baseline does not move.
    .where(
      and(eq(snapshots.buildId, buildId), ne(snapshots.reviewState, "accepted"), notSkippedFlaky()),
    );
  // The build's row-less shots, in one statement: an entry is never flaky, so none is skipped.
  await db
    .update(unchangedShots)
    .set(decision)
    .where(and(eq(unchangedShots.buildId, buildId), ne(unchangedShots.reviewState, "accepted")));
  const group = groupsOfBuild(db, buildId);
  const moved = await decideGroup(db, input.projectId, group, decision);
  await refreshBuilds(db, moved);
  return { buildId, verdict: await refreshDecided(db, buildId), buildIds: [buildId, ...moved] };
}
