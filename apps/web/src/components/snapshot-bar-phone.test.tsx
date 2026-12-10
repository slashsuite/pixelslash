// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { builds } from "#/db/schema";
import { must } from "#/test/must";
import { render, screen, waitFor } from "#/test/render";
import { snapshotView } from "#/test/snapshot-view";
import { seededStore } from "#/test/store";
import type { BarActions } from "./snapshot-bar-actions";
import { ViewerBar } from "./snapshot-panels";

/**
 * The review bar on a phone (below `sm`): it keeps only what a reviewer needs while comparing,
 * the review position, previous and next, Reject and Accept, each live and doing its job. The title,
 * the breadcrumbs and Flag detection are the page's (`ShotHeading`), not the bar's.
 */

beforeEach(() => {
  // Below sm: the query that `usePhone` asks never matches.
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function phoneBar() {
  const { db, project } = await seededStore();
  await db.insert(builds).values({
    id: "b1",
    projectId: project.id,
    commitSha: "a".repeat(40),
    branch: "feature/x",
    status: "changes",
  });
  const build = must((await db.select().from(builds))[0], "the build row");
  const calls: string[] = [];
  const call = (name: string) => () => {
    calls.push(name);
  };
  const actions: BarActions = {
    onPrevious: call("previous"),
    onNext: call("next"),
    onAccept: call("accept"),
    onReject: call("reject"),
    onFlag: call("flag"),
    flagOpen: false,
    onHelp: call("help"),
  };
  const { user } = await render(
    <ViewerBar
      breadcrumbs={<nav aria-label="Breadcrumb">trail</nav>}
      reviewable
      busy={false}
      error={null}
      actions={actions}
      build={build}
      snapshot={snapshotView({ diffStatus: "changed" })}
      label={{ component: null, story: "Hero", variants: [] }}
      position={2}
      total={3}
      review={{ index: 2, total: 3 }}
    />,
  );
  return { user, calls };
}

describe("the review bar on a phone", () => {
  test("walks: it shows the review position, and previous and next each move", async () => {
    const { user, calls } = await phoneBar();
    expect(screen.getByTestId("review-position").textContent).toBe("change 2 of 3");
    const previous = screen.getByRole("button", { name: "Previous shot" });
    const next = screen.getByRole("button", { name: "Next shot" });
    await waitFor(() => expect(previous.hasAttribute("disabled")).toBe(false));
    await user.click(previous);
    await user.click(next);
    expect(calls).toEqual(["previous", "next"]);
  });

  test("decides: Reject and Accept are both there, each live", async () => {
    const { user, calls } = await phoneBar();
    const reject = screen.getByRole("button", { name: /^Reject/ });
    const accept = screen.getByRole("button", { name: /^Accept/ });
    await waitFor(() => expect(accept.hasAttribute("disabled")).toBe(false));
    await user.click(reject);
    await user.click(accept);
    expect(calls).toEqual(["reject", "accept"]);
  });

  test("gives the rest to the page: no title, breadcrumbs or Flag detection in the bar", async () => {
    await phoneBar();
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Flag detection" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Keyboard shortcuts" })).toBeNull();
  });
});
