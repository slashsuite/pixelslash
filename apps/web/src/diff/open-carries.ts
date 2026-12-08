import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import {
  type Baseline,
  type BaselineSnapshot,
  type Baselines,
  baselineFor,
  snapshotKeyOf,
} from "#/db/baselines";
import { chunk, inChunks } from "#/db/chunks";
import type { Db } from "#/db/db";
import { type ReviewState, snapshots } from "#/db/schema";
import type { Comparer, SnapshotRow } from "./compare";

/** A shot that waits for a decision on a change it carries. */
export const waitsOnCarry = (shot: SnapshotRow) =>
  shot.reviewState === "pending" && shot.carriedFrom !== null;

/**
 * The shot a stored result has to be against to stand. Under an undecided pick that is the accepted
 * shot, and only once the two were compared (or cannot be, from another environment): the shot may
 * hold the very change that is undecided.
 */
function standsAgainst(shot: SnapshotRow, baseline: Baseline | undefined) {
  if (!baseline?.carry) return baseline?.shot;
  const { shot: pick, accepted } = baseline;
  const compared =
    pick.envFingerprint !== shot.envFingerprint || shot.diffResult?.differsFrom === pick.id;
  return compared ? accepted : undefined;
}

/**
 * The branch shots that came into a run waiting on a carried change. Such a shot keeps its carry
 * in every write of the run that gives it no other, so a run that errors or stops at its budget
 * loses none; `settle`, once main is measured, drops the ones that are answered.
 */
export class OpenCarries {
  private readonly ids: Set<string>;
  private readonly baselines: Baselines;

  /** `rows` as the run was given them; none on the default branch. */
  constructor(rows: SnapshotRow[], baselines: Baselines) {
    this.ids = new Set(rows.filter(waitsOnCarry).map((row) => row.id));
    this.baselines = baselines;
  }

  /** The carry of a shot that could not be compared. */
  unmeasured(shot: SnapshotRow): string | null {
    return this.ids.has(shot.id) ? shot.carriedFrom : null;
  }

  /** The carry of a shot `unchanged` against `baselineId`: none when that is main's own shot. */
  unchanged(shot: SnapshotRow, baselineId: string | null): string | null {
    const main = this.baselines.main.get(snapshotKeyOf(shot));
    return main?.id === baselineId ? null : this.unmeasured(shot);
  }

  /** `compare` for a shot that differs from the undecided `pick`: a result that keeps a carry says so. */
  past(pick: BaselineSnapshot, compare: Comparer): Comparer {
    return async (shot, baseline) => {
      const measured = await compare(shot, baseline);
      if (measured.changed || this.unchanged(shot, baseline.id) === null) return measured;
      return { ...measured, diffResult: { ...measured.diffResult, differsFrom: pick.id } };
    };
  }

  /**
   * Whether a result (or a re-baseline) with a kept carry is against the shot it would be measured
   * against now. It is not measured again, or a build resumed at its budget would measure the same
   * shots every run.
   */
  stands(shot: SnapshotRow, baseline: Baseline | undefined): boolean {
    const against = standsAgainst(shot, baseline);
    if (against === undefined || shot.baselineSnapshotId !== against.id) return false;
    if (shot.rebaselineNeeded) return this.unmeasured(shot) !== null;
    return shot.diffStatus === "unchanged" && this.unchanged(shot, against.id) !== null;
  }

  /**
   * Drop each kept carry that is answered: the shot was compared with main (`carryOpenFromMain`
   * then decides), or the root it names is accepted. A root that retention deleted is not. When the
   * root was rejected, only a match with main answers it: `carryOpenFromMain` would pass the shot on
   * an accept older than the rejection.
   */
  async settle(db: Db): Promise<void> {
    const carriers = await inChunks([...this.ids], 1, (part) =>
      db
        .select()
        .from(snapshots)
        .where(
          and(
            inArray(snapshots.id, part),
            eq(snapshots.diffStatus, "unchanged"),
            isNotNull(snapshots.carriedFrom),
          ),
        ),
    );
    const kept = carriers.filter((row) => {
      const pick = baselineFor(this.baselines, row);
      return row.carriedFrom !== pick?.carry || row.baselineSnapshotId !== pick.shot.id;
    });
    const roots = await inChunks(
      [...new Set(kept.flatMap((row) => row.carriedFrom ?? []))],
      1,
      (part) =>
        db
          .select({ id: snapshots.id, reviewState: snapshots.reviewState })
          .from(snapshots)
          .where(inArray(snapshots.id, part)),
    );
    const decided = new Map<string | null, ReviewState>(
      roots.map((root) => [root.id, root.reviewState]),
    );
    const answered = kept.filter((row) => {
      const root = decided.get(row.carriedFrom);
      if (root === "rejected") return row.mainDiffStatus === "unchanged";
      return row.mainDiffStatus !== null || root === "accepted";
    });
    const ids = answered.map((row) => row.id);
    await inOrder(chunk(ids, 1), async (part) => {
      await db.update(snapshots).set({ carriedFrom: null }).where(inArray(snapshots.id, part));
      return true;
    });
  }
}
