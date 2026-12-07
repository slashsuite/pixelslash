import type { Baseline, BaselineSnapshot } from "#/db/baselines";
import type { SnapshotWrites } from "#/db/snapshot-writes";
import { snapshotStem } from "#/db/stem";
import { reportError } from "#/server/sentry";
import type { BlobStore } from "#/storage/blobs";
import { UNCOMPARED } from "./build-writes";
import { type Comparer, type Measured, type SnapshotRow, diffKeyOf } from "./compare";

/** One shot of a run: what it is compared against, and the row that result is stored as. */

/** What storing a result needs: the overlays' store and the batch the row writes queue in. */
export type StoreDeps = { blobs: BlobStore; writes: SnapshotWrites };

/**
 * A shot with nothing to compare against. No baseline is `new`; a baseline rendered by a
 * different environment needs a re-baseline and is measured against nothing, so it never shows
 * a wall of false diffs. On the default branch it is accepted as the new baseline; a branch build
 * holding one has no verdict (`assertMeasured`, PS-282).
 */
function storeUncompared(
  deps: StoreDeps,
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
async function dropOwnOverlay(deps: StoreDeps, shot: SnapshotRow): Promise<void> {
  if (!shot.diffKey || shot.diffKey !== diffKeyOf(await snapshotStem(shot))) return;
  await deps.blobs
    .delete(shot.diffKey)
    .catch((e: unknown) => reportError(e, { area: "diff", step: "overlay" }));
}

/** Store a comparison: the shot it was against, and the open change it carries, if any (ob 1712). */
async function storeDiff(
  deps: StoreDeps,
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
  deps: StoreDeps,
  compare: Comparer,
  shot: SnapshotRow,
  baseline: BaselineSnapshot | undefined,
): Promise<void> {
  if (!baseline || baseline.envFingerprint !== shot.envFingerprint)
    return storeUncompared(deps, shot, baseline);
  await storeDiff(deps, shot, await compare(shot, baseline), { baseline, carriedFrom: null });
}

/**
 * The accepted shot's result for a shot that would carry an open change, when it is unchanged
 * against that too; null leaves the carry in place. The open shot's own bytes keep the result they
 * were measured with, so they are not compared again, and an accepted shot from another environment
 * says nothing. A shot of a passed build can be open and accepted at once: it is compared once.
 */
async function backAtAccepted(
  compare: Comparer,
  shot: SnapshotRow,
  { shot: open, accepted }: Baseline,
): Promise<{ measured: Measured; baseline: BaselineSnapshot } | null> {
  if (shot.imageSha256 !== null && shot.imageSha256 === open.imageSha256) return null;
  if (!accepted || accepted.id === open.id) return null;
  if (accepted.envFingerprint !== shot.envFingerprint) return null;
  const measured = await compare(shot, accepted);
  return measured.changed ? null : { measured, baseline: accepted };
}

/**
 * Compare one shot with its baseline. When the baseline holds an undecided change (ob 1712), a shot
 * unchanged against it carries that change, unless it is also unchanged against the accepted shot
 * (`backAtAccepted`): then it carries nothing. One that differs is measured against the accepted
 * shot, so a reviewer is always shown the change against an image someone accepted.
 */
export async function diffOne(
  deps: StoreDeps,
  compare: Comparer,
  shot: SnapshotRow,
  baseline: Baseline | undefined,
): Promise<void> {
  if (!baseline?.carry) return measureAgainst(deps, compare, shot, baseline?.shot);
  if (baseline.shot.envFingerprint === shot.envFingerprint) {
    const measured = await compare(shot, baseline.shot);
    if (!measured.changed) {
      const back = await backAtAccepted(compare, shot, baseline);
      if (back)
        return storeDiff(deps, shot, back.measured, { baseline: back.baseline, carriedFrom: null });
      return storeDiff(deps, shot, measured, {
        baseline: baseline.shot,
        carriedFrom: baseline.carry,
      });
    }
  }
  await measureAgainst(deps, compare, shot, baseline.accepted);
}
