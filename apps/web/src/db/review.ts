import { readThree } from "./read-three";
import type { A11yDiff } from "@slashsuite/pixelslash-engine/a11y-entry";
import type { Composition } from "@slashsuite/pixelslash-engine/composition-entry";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { nextToReviewId } from "#/lib/build-tabs";
import { SNAPSHOT_GROUPS, reviewGroupOf } from "#/lib/snapshot-groups";
import { STALE_FAILURE, explaining } from "#/ai/explain-pending";
import { type ApprovedEarlier, approvedEarlier } from "./approved-earlier";
import { cacheHit } from "./cache-hit";
import { notSkippedFlaky } from "./markers";
import { a11yDiffsOf } from "./review-a11y";
import { type Verdict, VERDICT_STATUSES, verdictOf } from "./verdict";
import {
  type CarriedRoot,
  type Decision,
  carriedRoots,
  decideGroup,
  groupOfShot,
  groupsOfBuild,
} from "./carried";
import { type Db, NotFoundError } from "./db";
import { getProject } from "./orgs";
import {
  NotReviewableError,
  REVIEWABLE,
  reviewableBuildId,
  reviewableSnapshot,
  statusOfBuild,
  whileReviewable,
} from "./reviewable";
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
import { refreshBuilds, refreshDecided } from "./refresh-decided";
import { rejectBehind } from "./rejected-behind";
import { materialise } from "./unchanged-shots";

/** A decision's outcome: the decided build, its verdict, and every build whose status it refreshed. */
export type Decided = { buildId: string; verdict: Verdict; buildIds: string[] };

/**
 * `onCommitted` is told the decided build's id once a decision's write has committed, before the
 * steps after it (the group, the other builds, the verdict) run, so a caller can sync that build
 * even when one of them throws (`decideThenSync`).
 */
export type Committing = { onCommitted?: (buildIds: string[]) => void };

export type SnapshotView = CarriedRoot & {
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
   * shot, which still waits for a decision. `CarriedRoot` is the build that holds it, for a link.
   */
  carriedFrom: string | null;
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
export async function buildView(
  db: Db,
  projectId: string,
  buildId: string,
  comparison?: { defaultBranch: string },
): Promise<BuildView> {
  const [build] = await db
    .select()
    .from(builds)
    .where(and(eq(builds.id, buildId), eq(builds.projectId, projectId)));
  if (!build) throw new NotFoundError("build");
  const shots = db
    .select(viewColumns())
    .from(buildShots)
    .leftJoin(users, eq(users.id, buildShots.reviewedBy))
    .where(eq(buildShots.buildId, buildId));
  // Commit review already fans out over builds. Only a single comparison has all three slots.
  const [rows, approved, rootOf] = comparison
    ? await readThree(
        shots,
        approvedEarlier(db, build, comparison.defaultBranch),
        carriedRoots(db, buildId),
      )
    : ([await shots, await approvedEarlier(db, build), await carriedRoots(db, buildId)] as const);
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
          ...rootOf(row.carriedFrom),
          approvedEarlier: approved.get(row.id) ?? null,
        }),
    )
    .toSorted(inReviewOrder);
  return { build, snapshots: ordered, summaryPending: explaining(build.aiSummaryQueuedAt, now) };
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
 * `reviewSnapshot`, also naming the builds it moved: the carried shots' builds as well (PS-23),
 * and those of the shots a rejection reaches behind it (`rejectBehind`).
 * Only a member of the project's org may decide; anyone else gets the not-found of a missing project.
 */
export async function decideShot(
  db: Db,
  input: ShotDecision & Committing,
): Promise<Decided & { snapshotId: string }> {
  await getProject(db, input.userId, input.projectId);
  const shot = await reviewableSnapshot(db, input.projectId, input.snapshotId);
  // A row-less shot gets its row here, so the decision (and who made it) is written to it.
  const snapshotId = await materialise(db, input.snapshotId);
  const decision: Decision = {
    reviewState: input.state,
    reviewedBy: input.userId,
    reviewedAt: new Date(),
  };
  // The same decision again keeps the first one's time, which a `ci` pick reads (`openParent`, `asItStood`), and its reviewer if it has one.
  // Not a person's first accept of a `changed` shot the server accepted: that is when a native twin goes stale (`changeCauses`).
  const again =
    shot.reviewState === input.state && (shot.reviewedBy !== null || shot.diffStatus !== "changed");
  const root = shot.carriedFrom ?? snapshotId;
  const at = { projectId: input.projectId, buildId: shot.buildId, root };
  const behind = input.state === "rejected" ? await rejectBehind(db, at, decision) : [];
  const write = db
    .update(snapshots)
    .set(again ? { reviewedBy: sql`coalesce(${snapshots.reviewedBy}, ${input.userId})` } : decision)
    .where(
      and(
        eq(snapshots.id, snapshotId),
        inArray(snapshots.buildId, whileReviewable(db, shot.buildId)),
      ),
    )
    .returning({ buildId: snapshots.buildId });
  // One transaction: the shots behind a rejected masked match are rejected with it, or not at all.
  const [written, ...rest] = await db.batch([write, ...behind]);
  if (written.length === 0) {
    const [row] = await statusOfBuild(db, shot.buildId);
    throw new NotReviewableError(row?.status ?? "missing");
  }
  input.onCommitted?.([shot.buildId]);
  const group = await decideGroup(db, input.projectId, groupOfShot(root), decision);
  const moved = [...new Set([...group, ...rest.flat().map((row) => row.buildId)])];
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
export async function decideAll(db: Db, input: BuildDecision & Committing): Promise<Decided> {
  await getProject(db, input.userId, input.projectId);
  const buildId = await reviewableBuildId(db, input.projectId, input.buildId);
  const decision = {
    reviewState: "accepted",
    reviewedBy: input.userId,
    reviewedAt: new Date(),
  } as const;
  const open = whileReviewable(db, buildId);
  const rows = db
    .update(snapshots)
    .set(decision)
    // A skipped flaky shot is never accepted in bulk (ob 1724): its baseline does not move.
    .where(
      and(
        inArray(snapshots.buildId, open),
        ne(snapshots.reviewState, "accepted"),
        notSkippedFlaky(),
      ),
    );
  // The build's row-less shots, in one statement: an entry is never flaky, so none is skipped.
  const entries = db
    .update(unchangedShots)
    .set(decision)
    .where(and(inArray(unchangedShots.buildId, open), ne(unchangedShots.reviewState, "accepted")));
  // One transaction, so the status read is the one both writes saw: no row written is no refusal.
  const [, , [at]] = await db.batch([rows, entries, statusOfBuild(db, buildId)]);
  if (!at || !REVIEWABLE.includes(at.status)) throw new NotReviewableError(at?.status ?? "missing");
  input.onCommitted?.([buildId]);
  const group = groupsOfBuild(db, buildId);
  const moved = await decideGroup(db, input.projectId, group, decision);
  await refreshBuilds(db, moved);
  return { buildId, verdict: await refreshDecided(db, buildId), buildIds: [buildId, ...moved] };
}
