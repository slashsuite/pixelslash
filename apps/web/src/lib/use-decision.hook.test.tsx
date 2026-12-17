// @vitest-environment happy-dom
import { redirect as makeRedirect } from "@tanstack/react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MOVE_FAILED_TEXT,
  type DecisionReply,
  type DecisionState,
  useDecision,
} from "#/lib/use-decision";
import { reloadOnce } from "#/lib/stale-chunk";
import { act, renderHook, waitFor } from "#/test/render";

const reported = vi.hoisted(() => [] as unknown[]);
vi.mock("#/lib/sentry-browser", () => ({
  reportBrowserError: (e: unknown) => reported.push(e),
}));

beforeEach(() => {
  reported.length = 0;
});

/**
 * A decision is one server call. The hook is driven with a stubbed `review` (the server fn) and
 * `go`, so the calls it makes are the whole proof: nothing here can read the build again. Where
 * each reply sends the reviewer is `destinationOf`'s table (`use-decision.test.ts`); this proves
 * the hook follows it, holds a second key, and keeps a refusal on screen.
 */

function mount(
  reply: () => Promise<DecisionReply>,
  reviewable = true,
  go: (calls: string[]) => (shot: { buildId: string; snapshotId: string }) => void = (calls) =>
    (shot) =>
      calls.push(`go ${shot.buildId}/${shot.snapshotId}`),
) {
  const calls: string[] = [];
  const { result: hook } = renderHook(() =>
    useDecision({
      reviewable,
      status: reviewable ? "changes" : "errored",
      review: (state) => {
        calls.push(`review ${state}`);
        return reply();
      },
      invalidate: async () => {
        calls.push("invalidate");
      },
      go: go(calls),
      toBuild: () => {
        calls.push("build");
      },
      toCommit: (commit) => {
        calls.push(`commit ${commit.sha}`);
      },
    }),
  );
  /** Presses a decision key and waits until the call it made has settled. */
  const press = async (state: DecisionState) => {
    await act(async () => hook.current.decide(state));
    await waitFor(() => expect(hook.current.busy).toBe(false));
  };
  return { calls, hook, press };
}

const at = (snapshotId: string, buildId = "b1") => ({ projectId: "p1", buildId, snapshotId });
const reply = (
  buildStatus: DecisionReply["buildStatus"],
  next: DecisionReply["next"],
  commit: DecisionReply["commit"] = null,
): DecisionReply => ({ buildStatus, next, commit });

describe("deciding on the shot on screen", () => {
  it("an accept calls the server once, then moves to the shot it named", async () => {
    const { calls, press } = mount(() => Promise.resolve(reply("changes", at("s2"))));
    await press("accepted");
    expect(calls).toEqual(["review accepted", "invalidate", "go b1/s2"]);
  });

  it("a refused decision stays on the shot and says why", async () => {
    const { calls, hook, press } = mount(() => Promise.reject(new Error("build is errored")));
    await press("accepted");
    expect(calls).toEqual(["review accepted"]);
    await waitFor(() => expect(hook.current.error).toBe("build is errored"));
    expect(hook.current.busy).toBe(false);
  });

  it("holds a recovery reload until the pending review settles", async () => {
    const review = Promise.withResolvers<DecisionReply>();
    const { hook } = mount(() => review.promise);
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
    try {
      await act(async () => hook.current.decide("accepted"));
      expect(reloadOnce("/build")).toBe(true);
      expect(assign).not.toHaveBeenCalled();
      await act(async () => review.resolve(reply("passed", null)));
      expect(assign).toHaveBeenCalledExactlyOnceWith("/build");
    } finally {
      assign.mockRestore();
      sessionStorage.clear();
    }
  });

  it("a second key while the first is in flight is ignored", async () => {
    const { promise: pending, resolve: settle } = Promise.withResolvers<DecisionReply>();
    const { calls, hook } = mount(() => pending);
    // Both keys land in one task, before React re-renders with `busy` set.
    await act(async () => {
      hook.current.decide("accepted");
      hook.current.decide("accepted");
    });
    expect(calls).toEqual(["review accepted"]);
    expect(hook.current.busy).toBe(true);
    await act(async () => settle(reply("changes", at("s2"))));
    await waitFor(() => expect(hook.current.busy).toBe(false));
    expect(calls).toEqual(["review accepted", "invalidate", "go b1/s2"]);
  });

  it("a build that takes no decisions sends nothing and says why", async () => {
    const { calls, hook, press } = mount(() => Promise.resolve(reply("changes", at("s2"))), false);
    await press("accepted");
    expect(calls).toEqual([]);
    expect(hook.current.error).toBe("This build is errored; a new build is needed.");
  });

  it("a refusal is shown, not reported", async () => {
    const { hook, press } = mount(() => Promise.reject(new Error("build is errored")));
    await press("accepted");
    await waitFor(() => expect(hook.current.error).toBe("build is errored"));
    expect(reported).toEqual([]);
  });

  it("a move that throws after the save is shown and reported once", async () => {
    const boom = new Error("navigation failed");
    const { hook, press } = mount(
      () => Promise.resolve(reply("changes", at("s2"))),
      true,
      () => () => {
        throw boom;
      },
    );
    await press("accepted");
    await waitFor(() => expect(hook.current.error).toBe(MOVE_FAILED_TEXT));
    expect(hook.current.busy).toBe(false);
    expect(reported).toEqual([boom]);
  });

  it("a move that rejects later is shown and reported once", async () => {
    const lost = new Error("navigation rejected");
    const { hook, press } = mount(
      () => Promise.resolve(reply("changes", at("s2"))),
      true,
      () => () => Promise.reject(lost),
    );
    await press("accepted");
    await waitFor(() => expect(hook.current.error).toBe(MOVE_FAILED_TEXT));
    expect(reported).toEqual([lost]);
  });

  it("a rejection that is not an Error reads as words and is reported once", async () => {
    const redirect = makeRedirect({ to: "/" });
    const { hook, press } = mount(() => Promise.reject(redirect));
    await press("accepted");
    await waitFor(() => expect(hook.current.error).toBe("Your session ended; sign in again."));
    expect(hook.current.error).not.toBe("[object Object]");
    expect(reported).toEqual([redirect]);
  });
});
