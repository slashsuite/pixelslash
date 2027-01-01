import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import type { diffPngs } from "@slashsuite/pixelslash-engine/diff";
import { and, eq } from "drizzle-orm";
import type { BaselineSnapshot, Baselines } from "#/db/baselines";
import type { Db } from "#/db/db";
import { mainFor } from "#/db/main-for";
import { heldShot } from "#/db/markers";
import { snapshots } from "#/db/schema";
import type { SnapshotWrites } from "#/db/snapshot-writes";
import type { BlobStore } from "#/storage/blobs";
import type { Budget } from "./budget";
import { maskedMatch } from "#/db/masked-match";
import { CiResultError, assertNoneRefused, sentBaselineIds, shotLabel } from "./ci-result";
import { type Comparer, type SnapshotRow, ciComparer, serverComparer } from "./compare";
import { measuredAs } from "./measured-as";

/**
 * A branch shot against main (ob 1723), for the branch page's final review: the newest accepted
 * shot of another branch at the merge-base (`mainFor`), measured once by the diff that
 * measured the shot against its own baseline, and stored beside that result. It is never a review
 * state itself, but a shot unchanged against its previous build that still differs from main and
 * was never accepted carries an open change, and that keeps the build at `changes` (PS-284,
 * `diff/open-vs-main.ts`). Only the result is stored, not an
 * overlay: the page draws its boxes from `mainDiffResult`.
 */

type MainFields = Pick<
  typeof snapshots.$inferInsert,
  "mainBaselineKey" | "mainBaselineSnapshotId" | "mainDiffStatus" | "mainDiffResult"
>;

const notMeasured: MainFields = {
  mainBaselineKey: null,
  mainBaselineSnapshotId: null,
  mainDiffStatus: null,
  mainDiffResult: null,
};

/**
 * The shot's own diff already is against main's shot: it is copied, not measured twice. The shot,
 * not its image key: one image is many shots' key, and their ignore areas may differ.
 */
function reusable(shot: SnapshotRow, main: BaselineSnapshot): boolean {
  return (
    shot.baselineSnapshotId === main.id &&
    shot.carriedFrom === null &&
    (shot.diffStatus === "changed" || shot.diffStatus === "unchanged")
  );
}

/**
 * Whether the stored result against main still stands for this pick, so a resumed run does not
 * measure it again. The pick is the shot, not its image key: one image is many shots' key, and
 * their ignore areas may differ. A row measured before the shot was stored has no id, and is
 * measured again.
 */
export function mainStands(shot: SnapshotRow, main: BaselineSnapshot | undefined): boolean {
  if (shot.mainBaselineSnapshotId !== (main?.id ?? null)) return false;
  if (!main) return shot.mainDiffStatus === "new";
  if (main.envFingerprint !== shot.envFingerprint) return shot.mainDiffStatus === null;
  return shot.mainDiffStatus !== null;
}

/** The main shot a result is against: its image, for the page, and the shot, for `mainStands`. */
const measuredAgainst = (main: BaselineSnapshot) => ({
  mainBaselineKey: main.imageKey,
  mainBaselineSnapshotId: main.id,
});

/**
 * Whether a CI run owes the shot's result against main's shot: its own result is `unchanged` only
 * through an area it does not declare (`maskedMatch`), and main's shot is not its baseline. The
 * CLI measures that one too (`against: "main"` in the engine's `ci-diff`).
 */
const owesMain = (shot: SnapshotRow, main: BaselineSnapshot) =>
  maskedMatch(shot) && shot.baselineSnapshotId !== main.id;

/** The CI run's result against main's shot, refused by name when it sent none. */
function ciMain(deps: { blobs: BlobStore; db: Db }): Comparer {
  const check = ciComparer(deps);
  return async (shot, main) => {
    const id = await measuredAs(deps.db, shot.ciResults, main);
    if (!sentBaselineIds(shot.ciResults).includes(id))
      throw new CiResultError(
        `no result against main's shot ${main.id}, which this shot needs because it matched its ` +
          "baseline only through an ignore area it does not declare; re-run the CI job with the latest CLI",
      );
    return check(shot, { ...main, id });
  };
}

async function against(
  compare: Comparer | null,
  shot: SnapshotRow,
  main: BaselineSnapshot | undefined,
  ci: Comparer | null = null,
): Promise<MainFields> {
  if (!main) return { ...notMeasured, mainDiffStatus: "new" };
  // A different environment would be a wall of false diffs: the page says it was not measured.
  if (main.envFingerprint !== shot.envFingerprint)
    return { ...notMeasured, ...measuredAgainst(main) };
  if (reusable(shot, main))
    return {
      ...measuredAgainst(main),
      mainDiffStatus: shot.diffStatus,
      mainDiffResult: shot.diffResult,
    };
  // A CI run measures each shot against its own pick, and against main's shot only for a masked
  // match: any other that cannot reuse its own diff is not measured against main, and none is ever
  // diffed here instead.
  const by = compare ?? (ci && owesMain(shot, main) ? ci : null);
  if (!by) return { ...notMeasured, ...measuredAgainst(main) };
  const measured = await by(shot, main);
  return {
    ...measuredAgainst(main),
    mainDiffStatus: measured.changed ? "changed" : "unchanged",
    mainDiffResult: measured.diffResult,
  };
}

/** Measure one shot against main and queue its row's write. */
async function diffAgainstMain(
  writes: SnapshotWrites,
  by: { compare: Comparer | null; ci: Comparer | null },
  shot: SnapshotRow,
  main: BaselineSnapshot | undefined,
): Promise<void> {
  writes.update(shot, await against(by.compare, shot, main, by.ci));
}

/**
 * Measure a branch build's shots against main (ob 1723), after their own diff and from what it
 * stored. On the server it never errors the build: what the budget leaves unmeasured stays null, and
 * the branch page says "not measured against main". A CI run's masked match that came without its
 * result against main is refused like a stale baseline: the shot keeps the reason and the build errors. What it does measure decides the verdict only through
 * `carryOpenFromMain` (PS-284), which reads the stored result afterwards.
 */
export async function measureAgainstMain(
  deps: {
    db: Db;
    blobs: BlobStore;
    diff?: typeof diffPngs | undefined;
    diffLimitMpx?: number | undefined;
    /** The run's writes; the caller writes what is left queued when this returns or throws. */
    writes: SnapshotWrites;
  },
  { buildId, only }: { buildId: string; only?: Set<string> | undefined },
  baselines: Baselines,
  budget: Budget | null,
) {
  const compare = budget ? serverComparer(deps) : null;
  const ci = budget ? null : ciMain(deps);
  const refused: string[] = [];
  const rows = await deps.db
    .select()
    .from(snapshots)
    .where(and(eq(snapshots.buildId, buildId), heldShot()));
  await inOrder(rows, async (shot) => {
    // A partial re-run (ob 1738) measures only the shots it was given.
    if (only && !only.has(shot.id)) return true;
    const main = mainFor(baselines, shot);
    if (mainStands(shot, main)) return true;
    if (budget && !budget.fits()) return false;
    const work = () => diffAgainstMain(deps.writes, { compare, ci }, shot, main);
    try {
      await (budget ? budget.spend(work) : work());
    } catch (e) {
      if (!(e instanceof CiResultError)) throw e;
      deps.writes.update(shot, { diffStatus: null, diffError: e.message });
      refused.push(`${shotLabel(shot)}: ${e.message}`);
    }
    if (deps.writes.full) await deps.writes.flush();
    return true;
  });
  await assertNoneRefused(deps.db, buildId, refused);
}
