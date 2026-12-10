import type { Db } from "#/db/db";
import { type SyncChecks, decideThenSync } from "#/db/decide-sync";
import { type NextStep, nextAfterDecision } from "#/db/change-set";
import { decideAll, decideShot } from "#/db/review";
import { NotReviewableError } from "#/db/reviewable";
import { warn } from "#/lib/log";

/**
 * The review server functions' work, with the GitHub sync passed in, so a test drives it against a
 * stand-in GitHub; `fns.ts` wires it to the signed-in user and `syncChecks`.
 */

/** A shot that is no longer reviewable is a conflict the page states, not a 404. */
function orConflict<T>(work: Promise<T>): Promise<T> {
  return work.catch((error: unknown) => {
    if (error instanceof NotReviewableError) throw new Error(error.message);
    throw error;
  });
}

type User = { id: string };

export type ShotReview = {
  projectId: string;
  snapshotId: string;
  state: "accepted" | "rejected";
  next: boolean;
};

/** Decide one shot, sync the PR check, and (with `next`) say where the reviewer goes. */
export async function reviewShotAs(db: Db, user: User, data: ShotReview, sync: SyncChecks) {
  const { next, ...decision } = data;
  const decided = await orConflict(
    decideThenSync(sync, (onCommitted) =>
      decideShot(db, { ...decision, userId: user.id, onCommitted }),
    ),
  );
  // Nowhere to go next: the build page. That is also the answer when the read below fails, since the
  // decision is already written and only the next shot is lost.
  const toBuild: NextStep = { buildStatus: decided.verdict, next: null, commit: null };
  if (!next) return { status: decided.verdict, ...toBuild };
  // `next` asks where the reviewer goes, read after the write, so moving on takes no second round
  // trip and another reviewer's reject in between shows in `buildStatus`.
  const after = await nextAfterDecision(db, {
    projectId: data.projectId,
    buildId: decided.buildId,
    // The decided shot's own id: a row-less shot has a new one once it is decided.
    snapshotId: decided.snapshotId,
  }).catch((e: unknown) => {
    warn(`reviewShot: next shot not read: ${e instanceof Error ? e.message : String(e)}`);
    return toBuild;
  });
  return { status: decided.verdict, ...after };
}

/** Accept every shot of the build and sync the PR check. */
export async function acceptBuildAs(
  db: Db,
  user: User,
  data: { projectId: string; buildId: string },
  sync: SyncChecks,
) {
  const decided = await orConflict(
    decideThenSync(sync, (onCommitted) => decideAll(db, { ...data, userId: user.id, onCommitted })),
  );
  return { status: decided.verdict };
}
