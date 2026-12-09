import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import { type Baselines, selectBaselines, snapshotKeyOf } from "#/db/baselines";
import { chunk, inChunks } from "#/db/chunks";
import type { Db } from "#/db/db";
import type { Build } from "#/db/builds";
import { ABANDONED_REASON } from "#/db/abandoned";
import { acceptSettledFlakyShots } from "#/db/flaky-main";
import { mainFor } from "#/db/main-for";
import { isMarker } from "#/db/markers";
import { markStale } from "#/db/stale-apply";
import { type DiffStatus, snapshots } from "#/db/schema";
import { NoRecoveryError, claimForRerun } from "./claim";
import type { SnapshotRow } from "./compare";
import { type ProjectOfBuild, projectOf } from "./build-writes";
import { waitsOnCarry } from "./open-carries";
import { carryOpenFromMain } from "./open-vs-main";
import { endErrored, endRun } from "./run-end";
import { assertMeasured } from "./measured";
import { type ProcessDeps, type ProcessResult, measureAll, processBuild } from "./process";
import { RunTimer } from "./run-timer";
import { materialiseAll } from "#/db/unchanged-shots";
import { buildShots } from "#/db/schema-unchanged-shots";

/**
 * Partial re-runs (ob 1738): measure again only the shots of a build that errored, or one shot
 * a reviewer picked, without a new CI run and without capturing anything (the server has no
 * browser; it re-diffs the PNGs it holds). Server-diff projects only: a CI project's results are
 * the CI job's, so it is refused, like ob 1545's recovery.
 */

/** A re-run that cannot start: the build is held by a run, or there is nothing to re-run. */
export class RerunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RerunError";
  }
}

/** The picked shot, which must be one of the build's own shots with an image. */
function targetOf<T extends { id: string; name: string; diffStatus: DiffStatus | null }>(
  rows: T[],
  snapshotId: string,
): T {
  const row = rows.find((r) => r.id === snapshotId);
  if (!row) throw new RerunError(`shot ${snapshotId} is not in this build`);
  if (isMarker(row)) throw new RerunError(`${row.name} was removed: there is no shot to re-diff`);
  return row;
}

/**
 * The result a review was given on: when a re-run measures the same, the review still stands.
 * `differsFrom` is how a run got there, not part of it.
 */
const resultOf = (row: SnapshotRow) =>
  JSON.stringify([
    row.diffStatus,
    row.diffResult && { ...row.diffResult, differsFrom: undefined },
    row.rebaselineNeeded,
    row.baselineKey,
    row.carriedFrom,
  ]);

/**
 * Forget the targets' results, so the run measures them (`stands` is false for a shot with no
 * status). The main fields are cleared too, so the shot is measured against main again; the
 * overlay keys stay, so the run can drop an overlay it no longer writes.
 */
/** What a re-diff clears before it measures. */
const CLEARED = {
  diffStatus: null,
  diffResult: null,
  rebaselineNeeded: false,
  diffError: null,
  mainBaselineKey: null,
  mainBaselineSnapshotId: null,
  mainDiffStatus: null,
  aiReview: null,
  aiQueuedAt: null,
  aiError: null,
} as const;

async function clearResults(db: Db, targets: SnapshotRow[]): Promise<void> {
  // The ten cleared fields are bound beside the ids.
  await inOrder(
    chunk(
      targets.map((t) => t.id),
      Object.keys(CLEARED).length,
    ),
    async (part) => {
      await db.update(snapshots).set(CLEARED).where(inArray(snapshots.id, part));
      return true;
    },
  );
}

/**
 * Send a shot's review back to pending: three fields bound beside the ids, and one more with
 * `keepRejected`, which leaves a rejected shot as it is.
 */
async function reopenReviews(db: Db, ids: string[], keepRejected = false): Promise<void> {
  const open = keepRejected ? ne(snapshots.reviewState, "rejected") : undefined;
  await inOrder(chunk(ids, 4), async (part) => {
    await db
      .update(snapshots)
      .set({ reviewState: "pending", reviewedBy: null, reviewedAt: null })
      .where(and(inArray(snapshots.id, part), open));
    return true;
  });
}

/** Measured the same as main's shot. A comparison with main that was not made is never a match. */
const matchesMain = (row: SnapshotRow, baselines: Baselines) =>
  row.mainDiffStatus === "unchanged" ||
  (row.diffStatus === "unchanged" &&
    row.baselineSnapshotId !== null &&
    row.baselineSnapshotId === mainFor(baselines, row)?.id);

/** `keep`: its review or its carry stands. `lift`: its rejection goes. `result`: `resultOf` decides. */
type Standing = "keep" | "lift" | "result";

/** `unchanged` with nothing carried: pending, such a shot passes. */
const passes = (row: SnapshotRow) => row.diffStatus === "unchanged" && row.carriedFrom === null;

/**
 * An accepted shot that measures the same, but for its carry: a run keeps the carry of a pending shot
 * only, and the accept answered this one.
 */
const acceptStands = (was: SnapshotRow, row: SnapshotRow) =>
  was.reviewState === "accepted" &&
  row.carriedFrom === null &&
  resultOf({ ...row, carriedFrom: was.carriedFrom }) === resultOf(was);

/**
 * What a re-diff does to a branch shot that was decided, or that waited on a carried change. A
 * rejection outlives every re-diff until the shot is measured to match main: a result that moved
 * would go to pending, and the next re-diff could pass it. One that matched main before this
 * re-diff was rejected for that, or came to match in a `processBuild` run, which lifts nothing: there
 * `resultOf` decides.
 */
function standingOf(was: SnapshotRow, row: SnapshotRow, baselines: Baselines): Standing {
  const matches = matchesMain(row, baselines);
  if (was.reviewState === "rejected") {
    if (row.diffStatus === null || !matches) return "keep";
    return was.mainDiffStatus === "unchanged" ? "result" : "lift";
  }
  if (acceptStands(was, row)) return "keep";
  const unanswered = passes(row) && !matches && row.mainDiffStatus === null;
  return waitsOnCarry(was) && unanswered ? "keep" : "result";
}

/** A kept shot keeps its old carry, unless it now shows a change of its own. */
const keepsCarry = (row: SnapshotRow) => row.diffStatus === null || row.diffStatus === "unchanged";

/**
 * The review rule for a re-diffed shot: one measured the same as before keeps its review; one whose
 * result moved goes back to pending, since the decision was on another result. On a branch
 * `standingOf` comes first. On the default branch a moved one is accepted again, as a fresh build's
 * would be (ob 1559), unless it is flaky (ob 1724) and its image is not settled.
 */
async function settleReviews(
  db: Db,
  { build, project, baselines }: { build: Build; project: ProjectOfBuild; baselines: Baselines },
  before: SnapshotRow[],
): Promise<void> {
  const onDefault = build.branch === project.defaultBranch;
  const measured = await inChunks(
    before.map((t) => t.id),
    0,
    (part) => db.select().from(snapshots).where(inArray(snapshots.id, part)),
  );
  const prior = new Map(before.map((row) => [row.id, row]));
  const standing = new Map<string, Standing>();
  const after: SnapshotRow[] = [];
  await inOrder(measured, async (row) => {
    const was = prior.get(row.id);
    const stands = was && !onDefault ? standingOf(was, row, baselines) : "result";
    standing.set(row.id, stands);
    const carriedFrom =
      stands === "keep" && was && keepsCarry(row) ? was.carriedFrom : row.carriedFrom;
    if (carriedFrom !== row.carriedFrom)
      await db.update(snapshots).set({ carriedFrom }).where(eq(snapshots.id, row.id));
    after.push({ ...row, carriedFrom });
    return true;
  });
  const unmoved = (row: SnapshotRow) => {
    const was = prior.get(row.id);
    return was !== undefined && resultOf(was) === resultOf(row);
  };
  const reopens = (row: SnapshotRow) => {
    const stands = standing.get(row.id);
    return stands === "lift" || (stands !== "keep" && !unmoved(row));
  };
  // Measured the same: the model's explanation of that result stands with the review (ob 1473).
  await inOrder(after.filter(unmoved), async (row) => {
    const aiReview = prior.get(row.id)?.aiReview ?? null;
    if (aiReview) await db.update(snapshots).set({ aiReview }).where(eq(snapshots.id, row.id));
    return true;
  });
  const moved = after.filter(reopens).map((row) => row.id);
  if (moved.length === 0) return;
  await reopenReviews(db, moved);
  if (!onDefault) return;
  const reviewedAt = new Date();
  await inOrder(chunk(moved, 2), async (part) => {
    await db
      .update(snapshots)
      .set({ reviewState: "accepted", reviewedAt })
      .where(
        and(inArray(snapshots.id, part), isNull(snapshots.flakeId), isNull(snapshots.staleOf)),
      );
    return true;
  });
  await acceptSettledFlakyShots(db, build, moved);
}

/**
 * Re-diff the shots of a build that errored (`snapshotId` null), or one shot a reviewer picked on a
 * build with a verdict, and give the build its verdict again. Errored shots are what a finalise
 * sent again measures already (ob 1545), so that is `processBuild`; a picked shot is measured on
 * its own, and the rest of the build keeps what it has, reviews included.
 */
export async function rerunShots(
  deps: ProcessDeps,
  build: Build,
  snapshotId: string | null,
): Promise<ProcessResult> {
  const project = await projectOf(deps.db, build);
  if (project.diffLocation === "ci") throw new NoRecoveryError();
  if (snapshotId === null) {
    if (build.status !== "errored")
      throw new RerunError(`build is ${build.status}: nothing errored`);
    // Swept before it was ever finalised (PS-324): its shots are a partial upload, and measuring
    // them would give a verdict on part of the build. Only sending the build again completes it.
    if (build.error === ABANDONED_REASON && build.processingStartedAt === null)
      throw new RerunError("this build was never finalised: send it again");
    return processBuild(deps, build);
  }
  return rediffShots(deps, build, [snapshotId]);
}

/**
 * Re-diff the picked shots of a build with a verdict, and give it its verdict again: one shot a
 * reviewer picked, or every shot of the build a review-UI override applies to (ob 1495). The rest
 * of the build keeps what it has, reviews included.
 */
export async function rediffShots(
  deps: ProcessDeps,
  build: Build,
  snapshotIds: string[],
): Promise<ProcessResult> {
  const project = await projectOf(deps.db, build);
  if (project.diffLocation === "ci") throw new NoRecoveryError();
  // Checked with nothing written: every id must name a shot of this build.
  const shown = await deps.db
    .select({ id: buildShots.id, name: buildShots.name, diffStatus: buildShots.diffStatus })
    .from(buildShots)
    .where(eq(buildShots.buildId, build.id));
  if (snapshotIds.map((id) => targetOf(shown, id)).length === 0)
    throw new RerunError("no shot to re-diff");
  const timer = new RunTimer(deps.now ?? Date.now, build, true);
  if (!(await claimForRerun(deps.db, build, timer.startedAt)))
    throw new RerunError(`build is ${build.status}: a diff run holds it or it has no verdict yet`);
  let ids: string[] = [];
  try {
    // A re-diff writes its shots: one held without a row of its own gets one first.
    const wanted = await materialiseAll(deps.db, snapshotIds);
    const rows = await deps.db.select().from(snapshots).where(eq(snapshots.buildId, build.id));
    const targets = wanted.map((id) => targetOf(rows, id));
    ids = targets.map((t) => t.id);
    await clearResults(deps.db, targets);
    // Only the targets are measured and no removed marker is written here (`markRemoved` runs in
    // `processBuild` alone), so the picks of the rows are all a re-diff reads.
    const held = rows.filter((row) => !isMarker(row));
    const baselines = await selectBaselines(deps.db, build, new Set(held.map(snapshotKeyOf)));
    // As the rows now are: a write sets only what differs from the row it is given (`SnapshotWrites`).
    const cleared = targets.map((t) => ({ ...t, ...CLEARED }));
    await timer.diff(() =>
      measureAll(deps, { build, project, only: new Set(ids) }, cleared, baselines),
    );
    await markStale(deps.db, build.id);
    await settleReviews(deps.db, { build, project, baselines }, targets);
    // `measureAll` carries for pending shots only: one that just lost its accept is pending now.
    if (build.branch !== project.defaultBranch) await carryOpenFromMain(deps.db, build);
    await assertMeasured(deps.db, build, project);
    return await endRun(deps, build, timer, ids);
  } catch (e) {
    // The reviews were on results the shots no longer have, so they are decided again. A branch
    // shot's rejection stands, or re-running the errored build could pass it.
    await reopenReviews(deps.db, ids, build.branch !== project.defaultBranch);
    return endErrored(deps.db, build, e, timer);
  }
}
