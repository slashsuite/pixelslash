import { holdReloads } from "#/lib/stale-chunk";
import { isRedirect } from "@tanstack/react-router";
import { useCallback, useRef, useState } from "react";
import type { ShotRef } from "#/db/change-set";
import type { BuildStatus } from "#/db/schema";
import { notReviewableText } from "#/lib/decide-block";
import { reportBrowserError } from "#/lib/sentry-browser";

export type DecisionState = "accepted" | "rejected";

/** A commit's change set, by its top-level project and sha. */
export type CommitRef = { projectId: string; sha: string };

/**
 * What a decision on the server answers: the build's status after the write, the next shot to
 * review (in this build, or another build of the commit's change set), and the change set's commit.
 */
export type DecisionReply = {
  buildStatus: BuildStatus;
  next: ShotRef | null;
  commit: CommitRef | null;
};

/** A move to another page; a navigation that rejects later is caught like one that throws. */
type Move = void | Promise<void>;

type Options = {
  /** False when the build takes no decisions: `decide` then sends nothing and says why. */
  reviewable: boolean;
  /** The build's status, for that reason. */
  status: BuildStatus;
  /** Sends the decision to the server. */
  review: (state: DecisionState) => Promise<DecisionReply>;
  /** Marks the loaded pages stale, so the build page read next shows the decision in its counts. */
  invalidate: () => Promise<void>;
  /** Moves to another shot, of this build or another. */
  go: (shot: ShotRef) => Move;
  /** Moves to the build page. */
  toBuild: () => Move;
  /** Moves to the commit's page, where its whole change set is listed. */
  toCommit: (commit: CommitRef) => Move;
};

/** Where the reviewer goes once a decision lands. */
export type Destination =
  | { to: "shot"; shot: ShotRef }
  | { to: "commit"; commit: CommitRef }
  | { to: "build" };

/**
 * Where a landed decision sends the reviewer: an accept on a build that still takes decisions goes
 * to the next shot the reply names, else the change set's commit, else the build page. A reject, or
 * a build failed meanwhile (another reviewer's reject can land between this accept and the reply),
 * goes to the build page.
 */
export function destinationOf(state: DecisionState, reply: DecisionReply): Destination {
  const stillDecidable = reply.buildStatus === "changes" || reply.buildStatus === "passed";
  if (state !== "accepted" || !stillDecidable) return { to: "build" };
  if (reply.next) return { to: "shot", shot: reply.next };
  if (reply.commit) return { to: "commit", commit: reply.commit };
  return { to: "build" };
}

/**
 * What a failed decision says. A refusal (an `Error` from the server) says its own message; a
 * redirect thrown by an ended session says so; anything else says to reload.
 */
/** What a decision that saved, then failed to move on, says. */
export const MOVE_FAILED_TEXT = "The decision was saved; the next page did not open. Reload it.";

function decisionErrorText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (isRedirect(e)) {
    return "Your session ended; sign in again.";
  }
  return "The decision did not finish; reload the page and check this shot.";
}

/** Takes the reviewer where a landed decision sends them. */
function moveTo(where: Destination, to: Pick<Options, "go" | "toBuild" | "toCommit">): Move {
  if (where.to === "shot") return to.go(where.shot);
  if (where.to === "commit") return to.toCommit(where.commit);
  return to.toBuild();
}

/** Marks the loaded pages stale; a failure there is reported, never shown, since the move goes on. */
function markStale(invalidate: () => Promise<void>): void {
  invalidate().catch(reportBrowserError);
}

/**
 * Accept or reject the shot on screen. An accept that lands moves the reviewer on to the next shot
 * still awaiting one: in this build first, then in the other builds of the commit's change set (a
 * project and its subprojects). With none left it goes to the commit's page for a change set, and
 * to the build page for a lone build; the reply carries that shot, read
 * after the decision because this shot's loaded data predates decisions made on the others since it
 * was opened, so a decision is one server call. A reject always goes to the build page: it fails
 * the build, and a failed build takes no more decisions, so the next shot would be a dead screen.
 * A refused decision is shown; a failed move after a save, or a rejection that is not an `Error`,
 * is shown and reported as well.
 */
export function useDecision(opts: Options) {
  const { reviewable, status, review, invalidate, go, toBuild, toCommit } = opts;
  const [busy, setBusy] = useState(false);
  // A ref as well as state: a second key in the same task as the first must see the first in flight.
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);
  // The decision saved but the move failed: unexpected, so reported, and shown as saved so the
  // reviewer does not decide again.
  const moveFailed = useCallback((e: unknown) => {
    reportBrowserError(e);
    setError(MOVE_FAILED_TEXT);
  }, []);
  const decide = useCallback(
    (state: DecisionState) => {
      if (inFlight.current) return;
      if (!reviewable) {
        setError(notReviewableText(status));
        return;
      }
      inFlight.current = true;
      setBusy(true);
      setError(null);
      holdReloads(review(state))
        .then(
          (reply) => {
            try {
              // Not awaited: it reloads the page being left; marking the pages stale is enough.
              markStale(invalidate);
              const moved = moveTo(destinationOf(state, reply), { go, toBuild, toCommit });
              void Promise.resolve(moved).catch(moveFailed);
            } catch (e) {
              moveFailed(e);
            }
          },
          (e: unknown) => {
            // A refusal (an Error from the server) is expected and only shown; anything else is reported.
            if (!(e instanceof Error)) reportBrowserError(e);
            setError(decisionErrorText(e));
          },
        )
        .finally(() => {
          inFlight.current = false;
          setBusy(false);
        });
    },
    [reviewable, status, review, invalidate, go, toBuild, toCommit, moveFailed],
  );
  return { busy, error, decide };
}
