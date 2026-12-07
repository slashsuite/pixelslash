import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import type { diffPngs } from "@slashsuite/pixelslash-engine/diff";
import {
  type Baseline,
  type Baselines,
  type BaselineSnapshot,
  baselineFor,
  pickOptions,
} from "#/db/baselines";
import type { Db } from "#/db/db";
import { type Build, getBuild } from "#/db/builds";
import { markStale } from "#/db/stale-apply";
import { SnapshotWrites } from "#/db/snapshot-writes";
import { written } from "./written";
import { type PartTimer, timeIf } from "#/server/server-timing";
import type { BlobStore } from "#/storage/blobs";
import { CiResultError, refusedMessage } from "./ci-result";
import { claim, dead, refuseRecovery } from "./claim";
import { RunTimer } from "./run-timer";
import { shotsToMeasure } from "./held-reconcile";
import {
  type Comparer,
  type Measured,
  type SnapshotRow,
  DiffRefusedError,
  ciComparer,
  diffKeyOf,
  serverComparer,
  timedComparer,
} from "./compare";
import { snapshotStem } from "#/db/stem";
import { measureAgainstMain } from "./against-main";
import { Budget, DiffCeilingError } from "./budget";
import {
  type ProjectOfBuild,
  UNCOMPARED,
  acceptDefaultBranchBuild,
  clearMarkers,
  markErrored,
  markRemoved,
  projectOf,
} from "./build-writes";
import { ShotsUnmeasuredError, UnmeasuredError, assertMeasured } from "./measured";
import { currentResult, endErrored, endRun, resultOf } from "./run-end";
import { carryOpenFromMain } from "./open-vs-main";
import { withOverrides } from "./with-overrides";
import type { ExplainQueue } from "#/ai/explain-queue";
import { reportError } from "#/server/sentry";

export { NoRecoveryError, STALE_PROCESSING_MS } from "./claim";

/**
 * The server diff (ob 1470): when a build is finalised, pick each shot's baseline and measure it
 * with the engine's diff, the same code the CLI runs, so a run here and a run there agree. The
 * server adds only the things the engine does not know about: which baseline, which stored
 * options and ignore areas, and the build status.
 *
 * A project that diffs in CI (ob 1727) runs none of the diff here: the CLI measured each shot
 * against the baseline this same pick gave it, and the server checks and stores what it sent
 * (`ci-result.ts`). Every shot of a build is measured in one place; a CI result that is missing,
 * malformed or measured against another baseline errors the shot and the build, and is never
 * diffed here instead.
 */

export type ProcessDeps = {
  db: Db;
  blobs: BlobStore;
  /** The clock the budget reads; a test passes a fake one. workerd advances it at I/O, and each shot ends in a blob write. */
  now?: (() => number) | undefined;
  /** The engine's diff; a test passes one that throws to prove a CI build never calls it. */
  diff?: typeof diffPngs | undefined;
  /** The self-host's admission limit in Mpx, `DIFF_LIMIT_MPX`; unset admits every shot. */
  diffLimitMpx?: number | undefined;
  /** Where the changed shots go to be explained (ob 1875); a test passes one in memory. */
  explainQueue?: ExplainQueue | undefined;
  /** `MODEL_KEY_SECRET`, which opens the project's stored model key (ob 1786). */
  modelKeySecret?: string | undefined;
  /** Counts the run's baseline pick, measuring and removed markers into the request's `Server-Timing`. */
  timer?: PartTimer | undefined;
};

/** A run's deps, with the batch its row writes queue in (`SnapshotWrites`). */
type RunDeps = ProcessDeps & { writes: SnapshotWrites };

/**
 * A shot with nothing to compare against. No baseline is `new`; a baseline rendered by a
 * different environment needs a re-baseline and is measured against nothing, so it never shows
 * a wall of false diffs. On the default branch it is accepted as the new baseline; a branch build
 * holding one has no verdict (`assertMeasured`, PS-282).
 */
function storeUncompared(
  deps: RunDeps,
  shot: SnapshotRow,
  baseline: BaselineSnapshot | undefined,
): void {
  // A shot measured again against another baseline may have had an overlay; one that now has no
  // overlay to write drops it.
  deps.writes.update(
    shot,
    baseline
      ? {
          ...UNCOMPARED,
          rebaselineNeeded: true,
          baselineKey: baseline.imageKey,
          baselineSnapshotId: baseline.id,
        }
      : {
          ...UNCOMPARED,
          diffStatus: "new",
          baselineKey: null,
          baselineSnapshotId: null,
        },
    () => dropOwnOverlay(deps, shot),
  );
}

/**
 * Only the server's own overlay goes; a mask a CI run uploaded is part of the upload, like the shot.
 * It runs after the batch that stopped the row naming it, so a delete that fails leaves a stray blob,
 * not a wrong result: it is reported, and the batch's other shots still drop theirs.
 */
async function dropOwnOverlay(deps: ProcessDeps, shot: SnapshotRow): Promise<void> {
  if (!shot.diffKey || shot.diffKey !== diffKeyOf(await snapshotStem(shot))) return;
  await deps.blobs
    .delete(shot.diffKey)
    .catch((e: unknown) => reportError(e, { area: "diff", step: "overlay" }));
}

/** Store a comparison: the shot it was against, and the open change it carries, if any (ob 1712). */
async function storeDiff(
  deps: RunDeps,
  shot: SnapshotRow,
  measured: Measured,
  against: { baseline: BaselineSnapshot; carriedFrom: string | null },
): Promise<void> {
  const { baseline, carriedFrom } = against;
  const diffKey = await measured.diffKey();
  // A shot measured again may have had an overlay (against another baseline) that this one, the
  // same bytes, no longer needs (ob 1948).
  const then = diffKey ? undefined : () => dropOwnOverlay(deps, shot);
  const fields = {
    diffMs: measured.compareMs?.() ?? null,
    baselineKey: baseline.imageKey,
    baselineSnapshotId: baseline.id,
    diffKey,
    diffStatus: measured.changed ? "changed" : "unchanged",
    diffResult: measured.diffResult,
    rebaselineNeeded: false,
    carriedFrom,
    measuredBy: measured.measuredBy,
    engineVersion: measured.engineVersion,
    diffError: null,
    // An explanation was of the result this one replaces (ob 1473).
    aiReview: null,
  } as const;
  deps.writes.update(shot, fields, then);
}

async function measureAgainst(
  deps: RunDeps,
  compare: Comparer,
  shot: SnapshotRow,
  baseline: BaselineSnapshot | undefined,
): Promise<void> {
  if (!baseline || baseline.envFingerprint !== shot.envFingerprint)
    return storeUncompared(deps, shot, baseline);
  await storeDiff(deps, shot, await compare(shot, baseline), { baseline, carriedFrom: null });
}

/**
 * Compare one shot with its baseline. When the baseline holds an undecided change (ob 1712), an
 * identical shot carries that change and one that differs is measured against the accepted shot,
 * so a reviewer is always shown the change against an image someone accepted.
 */
async function diffOne(
  deps: RunDeps,
  compare: Comparer,
  shot: SnapshotRow,
  baseline: Baseline | undefined,
): Promise<void> {
  if (!baseline?.carry) return measureAgainst(deps, compare, shot, baseline?.shot);
  if (baseline.shot.envFingerprint === shot.envFingerprint) {
    const measured = await compare(shot, baseline.shot);
    if (!measured.changed)
      return storeDiff(deps, shot, measured, {
        baseline: baseline.shot,
        carriedFrom: baseline.carry,
      });
  }
  await measureAgainst(deps, compare, shot, baseline.accepted);
}

type FailedShot = { reason: string; refused: boolean };

export type ProcessResult = {
  status: Build["status"];
  error: string | null;
  /** Shots a finalise sent again would still measure; non-zero only when the budget stopped the run. */
  unmeasured: number;
};

/**
 * Whether a shot's stored result still stands. It does when it was measured (a status, or a
 * re-baseline that measured nothing) against the baseline shot that would be picked now (the shot,
 * not its image key: one image is many shots' key, and they may differ in environment), carrying the
 * change that would be carried now. The baseline is chosen from other builds' shots, and one can
 * be accepted or decided between two runs; a shot measured against another baseline is measured
 * again, so a resumed build ends with the verdict a single run would have given. A shot's own
 * image, options and ignore areas cannot change: the build is closed to uploads once finalised. A
 * review-UI override can (ob 1495), and `withOverrides` clears a result it moved before this runs.
 */
function stands(shot: SnapshotRow, baseline: Baseline | undefined): boolean {
  if (shot.diffStatus === null && !shot.rebaselineNeeded) return false;
  if (shot.baselineSnapshotId === (baseline?.shot.id ?? null))
    return shot.carriedFrom === (baseline?.carry ?? null);
  return measuredPastCarry(shot, baseline);
}

/** Measured against the accepted shot because it differed from an undecided one (`diffOne`). */
function measuredPastCarry(shot: SnapshotRow, baseline: Baseline | undefined): boolean {
  if (!baseline?.carry || shot.carriedFrom !== null) return false;
  return shot.baselineSnapshotId === (baseline.accepted?.id ?? null);
}

/**
 * Measure the shots whose stored result no longer stands, under this run's budget. Throws
 * `DiffCeilingError` when the budget stops it with shots left; what it measured stays stored.
 */
async function measure(deps: RunDeps, rows: SnapshotRow[], baselines: Baselines, budget: Budget) {
  const compare = serverComparer(deps);
  const failed: FailedShot[] = [];
  // `done` is the count of shots before this one.
  await inOrder(rows, async (shot, done) => {
    const baseline = baselineFor(baselines, shot);
    if (!stands(shot, baseline)) {
      if (!budget.fits())
        throw new DiffCeilingError(done, rows.length, budget.used(), budget.slowest);
      await budget.spend(async (began) => {
        const timed = timedComparer(compare, deps.now ?? Date.now, began);
        const failure = await diffOrRecord(deps, timed, shot, baseline);
        if (failure) failed.push(failure);
      });
      // Outside the shot's spend: a batch is the run's write, not one shot's compare.
      if (deps.writes.full) await deps.writes.flush();
    }
    return true;
  });
  if (failed.length > 0) {
    // A re-run cannot help a shot over a size limit; say so only when some failed shot could be helped.
    const rerun = failed.every((f) => f.refused) ? "" : "; re-run them from the build page.";
    const named = failed.map((f) => f.reason).join("; ");
    throw new ShotsUnmeasuredError(
      `${failed.length} of ${rows.length} shots could not be measured${rerun || "."} ${named}`,
    );
  }
}

const shotLabel = (shot: SnapshotRow) => `${shot.name} (${shot.viewport}, ${shot.theme})`;

/**
 * Measure one shot on the server; one whose diff throws (its baseline missing from storage, a PNG
 * that does not decode) keeps the reason in `diff_error` and is left unmeasured, and the others are
 * still measured (ob 1738). The build errors naming it, and a re-run measures only what is left.
 */
async function diffOrRecord(
  deps: RunDeps,
  compare: Comparer,
  shot: SnapshotRow,
  baseline: Baseline | undefined,
): Promise<FailedShot | null> {
  try {
    await diffOne(deps, compare, shot, baseline);
    return null;
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    const refused = e instanceof DiffRefusedError;
    if (!refused) reportError(e, { area: "diff", step: "shot" });
    deps.writes.update(shot, {
      diffStatus: null,
      diffResult: null,
      rebaselineNeeded: false,
      diffError: reason,
      diffMs: null,
    });
    return { reason: `${shotLabel(shot)}: ${reason}`, refused };
  }
}

/**
 * Store the results a CI run sent (ob 1727). No PNG is read: each shot is a check of some JSON. A
 * shot whose result is refused keeps the reason in `diff_error` and is left unmeasured; the others
 * are stored, and the build errors with the count and the first few by name. It keeps the server
 * diff's budget (`DiffCeilingError`), so no finalise outlasts the CLI's wait, which on Workers
 * would cancel the run with the request; the next finalise checks the rest.
 */
async function measureFromCi(deps: RunDeps, rows: SnapshotRow[], baselines: Baselines) {
  const budget = new Budget(deps.now ?? Date.now);
  // Refused by an earlier run of this build, which stopped at the ceiling: counted with its reason
  // then, not checked again, so each resume moves past it.
  const refused = rows
    .filter((r) => r.diffError !== null)
    .map((r) => `${shotLabel(r)}: ${r.diffError}`);
  await inOrder(rows, async (shot, done) => {
    // The pick `POST /baselines` told the CLI, which sent each shot's fingerprint (PS-283).
    const baseline = baselineFor(baselines, shot);
    if (stands(shot, baseline) || shot.diffError !== null) return true;
    if (!budget.fits())
      throw new DiffCeilingError(done, rows.length, budget.used(), budget.slowest);
    await budget.spend(async () => {
      try {
        await diffOne(deps, ciComparer(deps.blobs), shot, baseline);
      } catch (e) {
        if (!(e instanceof CiResultError)) throw e;
        deps.writes.update(shot, { diffStatus: null, diffError: e.message });
        refused.push(`${shotLabel(shot)}: ${e.message}`);
      }
    });
    if (deps.writes.full) await deps.writes.flush();
    return true;
  });
  if (refused.length > 0) throw new Error(refusedMessage(refused, rows.length));
}

/**
 * Measure every shot against its own baseline, in CI's results or here under the run's budget,
 * then a branch build's against main with what that budget leaves (ob 1723), and what differs from
 * main without having been accepted is carried as an open change (PS-284). Only the server diff
 * reads the review-UI overrides; a CI project's results are measured with the config alone.
 */
export async function measureAll(
  deps: ProcessDeps,
  { build, project, only }: { build: Build; project: ProjectOfBuild; only?: Set<string> },
  rows: SnapshotRow[],
  baselines: Baselines,
) {
  const budget = project.diffLocation === "ci" ? null : new Budget(deps.now ?? Date.now);
  const run: RunDeps = { ...deps, writes: new SnapshotWrites(deps.db) };
  await written(run.writes, async () => {
    if (!budget) return measureFromCi(run, rows, baselines);
    const resolved = await withOverrides(deps.db, run.writes, build.projectId, rows);
    await measure(run, resolved, baselines, budget);
  });
  if (build.branch === project.defaultBranch) return;
  // Reads the rows back, so after the writes above are in.
  await written(run.writes, () =>
    measureAgainstMain(run, { buildId: build.id, only }, baselines, budget),
  );
  await carryOpenFromMain(deps.db, build);
}

/**
 * Another run holds the build: its status. A CI project's build whose run died is not run again
 * (`claim`), so it is ended here, naming what to do.
 */
async function heldElsewhere(db: Db, build: Build, ci: boolean): Promise<ProcessResult> {
  const current = await getBuild(db, build.projectId, build.id);
  const startedAt = current.processingStartedAt;
  if (ci && startedAt && dead(current)) {
    const died = "the run measuring this build died; re-run the CI job";
    // The dead run's claim: a run started since holds a newer one, and its build is not ended here.
    const ended = await markErrored(db, current, new Error(died), { startedAt });
    if (ended === null) return currentResult(db, current);
    return { status: "errored", error: died, unmeasured: 0 };
  }
  return resultOf(current);
}

/**
 * The ceiling is the budget working as designed, not a failure: the next finalise resumes. An
 * unmeasured build is what the upload held, not a fault; so is a size refusal met outside `measure`.
 */
function reportBuildFailure(e: unknown): void {
  if (
    e instanceof DiffCeilingError ||
    e instanceof UnmeasuredError ||
    e instanceof ShotsUnmeasuredError ||
    e instanceof DiffRefusedError
  )
    return;
  reportError(e, { area: "diff", step: "build" });
}

/**
 * Diff the shots of a finalised build that have no result and move it to its verdict. It takes `processing` (just
 * finalised), `errored` (a retry after a failure such as a transient R2 miss) and a `processing`
 * build whose run died (see `STALE_PROCESSING_MS`); any other build has moved on and is left
 * alone. The take is atomic, so a finalise retried while a run is live gets that run's status
 * back instead of a second, racing diff.
 *
 * A build too big for one run's budget is resumed, not restarted (ob 1645): a run measures what
 * the budget allows and ends the build `errored` naming how many are left, and the next one keeps
 * what stands (`stands`) and measures the rest. The build is never given a verdict while a shot is
 * unmeasured. The budget is per run, so a run always measures at least one shot and repeated
 * finalises reach the end.
 *
 * The verdict write is inside the try (ob 1561): a status write that throws must end the build at
 * `errored` with the reason, never leave it looking like it is still being measured.
 *
 * The run times itself (ob 1792): the verdict, or the error, stores when the run ended, how long it
 * waited and how long the diff took, before the explanations are queued, so the queue's own timings
 * are written after these and never over them.
 */
export async function processBuild(deps: ProcessDeps, build: Build): Promise<ProcessResult> {
  if (build.status !== "processing" && build.status !== "errored")
    return { status: build.status, error: build.error, unmeasured: 0 };
  const project = await projectOf(deps.db, build);
  const ci = project.diffLocation === "ci";
  refuseRecovery(build, ci);
  const timer = new RunTimer(deps.now ?? Date.now, build, build.processingStartedAt !== null);
  if (!(await claim(deps.db, build, { ci, startedAt: timer.startedAt })))
    return heldElsewhere(deps.db, build, ci);
  try {
    await clearMarkers(deps, build);
    const { rows, baselines } = await timeIf(deps.timer, "baselines", () =>
      shotsToMeasure(deps.db, build, pickOptions(build, ci)),
    );
    await timeIf(deps.timer, "measure", () =>
      timer.diff(() => measureAll(deps, { build, project }, rows, baselines)),
    );
    await timeIf(deps.timer, "removed", () => markRemoved(deps, build, baselines.removed));
    await assertMeasured(deps.db, build, project);
    // Before the default branch accepts: a native shot of a stale key is left for a person (PS-297).
    await markStale(deps.db, build.id);
    await acceptDefaultBranchBuild(deps.db, build, project);
    // Awaited: a verdict write that throws is this catch's to end at errored (ob 1561).
    return await endRun(deps, build, timer);
  } catch (e) {
    reportBuildFailure(e);
    const ended = await endErrored(deps.db, build, e, timer);
    return e instanceof DiffCeilingError && ended.status === "errored"
      ? { ...ended, unmeasured: e.unmeasured }
      : ended;
  }
}
