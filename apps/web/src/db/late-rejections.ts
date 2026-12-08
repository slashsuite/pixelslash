import { type SQL, and, eq, inArray, isNull, lt, notExists, or } from "drizzle-orm";
import type { Db } from "./db";
import { type BuildStatus, builds, snapshots } from "./schema";
import type { ShotSource } from "./schema-unchanged-shots";
import { verdictOf } from "./verdict";

/**
 * A `ci` pick is made twice, at `POST /baselines` and at finalise, and a rejection in between fails
 * a build the first one could pick. With the cutoff (`decidedBy`) that build is read as it stood:
 * an accept given in between is no baseline either.
 */

/** The builds a pick reads: at a verdict and not rejected, or rejected only since `decidedBy`. */
export function pickable(db: Db, decidedBy: Date | undefined): SQL | undefined {
  const open = inArray(builds.status, ["changes", "passed"]);
  if (!decidedBy) return open;
  const early = db
    .select({ id: snapshots.id })
    .from(snapshots)
    .where(
      and(
        eq(snapshots.buildId, builds.id),
        eq(snapshots.reviewState, "rejected"),
        or(isNull(snapshots.reviewedAt), lt(snapshots.reviewedAt, decidedBy)),
      ),
    );
  return or(open, and(eq(builds.status, "failed"), notExists(early)));
}

/** What `asItStood` reads of a shot beside its result and review state, to spread into a select. */
export const verdictColumns = (t: ShotSource) => ({
  reviewedAt: t.reviewedAt,
  staleOf: t.staleOf,
  flakeId: t.flakeId,
  flakyPolicy: t.flakyPolicy,
});

type Row = Parameters<typeof verdictOf>[0][number] & {
  buildId: string;
  buildStatus: BuildStatus;
  reviewedAt: Date | null;
};

const withPending = <T extends Row>(row: T): T => ({ ...row, reviewState: "pending" });

/**
 * The rows with each `failed` build's rejections taken back, and its verdict without them or the
 * accepts since `decidedBy`. Such an accept is marked (`acceptedLate`), not taken back: the branch's
 * own next shot with those pixels has nothing left to wait for.
 */
export function asItStood<T extends Row>(rows: T[], decidedBy: Date | undefined) {
  const failed = new Map<string, T[]>();
  const stood = rows.map((row) => {
    if (row.buildStatus !== "failed") return { row, acceptedLate: false };
    const accepted = row.reviewState === "accepted";
    const late = decidedBy !== undefined && row.reviewedAt !== null && row.reviewedAt >= decidedBy;
    const acceptedLate = accepted && late;
    const then = accepted && !late ? row : withPending(row);
    const shots = failed.get(row.buildId);
    if (shots) shots.push(then);
    else failed.set(row.buildId, [then]);
    return { row: acceptedLate ? row : then, acceptedLate };
  });
  const verdicts = new Map([...failed].map(([id, shots]) => [id, verdictOf(shots)]));
  return stood.map(({ row, acceptedLate }) =>
    Object.assign({}, row, {
      acceptedLate,
      buildStatus: verdicts.get(row.buildId) ?? row.buildStatus,
    }),
  );
}
