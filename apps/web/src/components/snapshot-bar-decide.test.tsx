// @vitest-environment happy-dom
import { eq } from "drizzle-orm";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { builds, users } from "#/db/schema";
import { context, onlyShot, sha, upload } from "#/diff/test-builds";
import { RED, shot } from "#/diff/test-shots";
import { LOADING_TEXT, STALLED_TEXT } from "#/lib/decide-block";
import { Route } from "#/routes/projects/$projectId.builds.$buildId_.snapshots.$snapshotId";
import { snapshotPageFor } from "#/server/snapshot-page";
import { must } from "#/test/must";
import { render, screen, waitFor, within } from "#/test/render";
import { snapshotView } from "#/test/snapshot-view";
import { seededStore } from "#/test/store";
import type { BarActions } from "./snapshot-bar-actions";
import { ViewerBar } from "./snapshot-panels";

/**
 * Why Reject and Accept do nothing, said as text in the sticky bar: before hydration, on a build
 * that takes no decisions, and when the server refuses the decision (which used to sit at the top
 * of the viewer and scroll away on a tall shot).
 */

const held = vi.hoisted(() => ({ store: undefined as unknown, reported: [] as unknown[] }));

vi.mock("#/server/env", () => ({
  blobStore: () => held.store,
  imageSigningSecret: () => "test-signing-secret",
}));
vi.mock("#/components/shell", () => ({ AppBrand: () => null, AppControls: () => null }));
vi.mock("#/server/session", () => import("#/test/render").then((m) => m.serverSession));
vi.mock("../../../../packages/engine/src/diff-module.bun.ts", () => import("#/test/diff-module"));
vi.mock<Record<string, unknown>>(import("#/server/fns"), async (actual) => ({
  ...(await actual()),
  reviewShot: () => Promise.reject(new Error("build is errored")),
}));
vi.mock("#/lib/sentry-browser", () => ({
  startNextShotSpan: () => () => undefined,
  reportBrowserError: (e: unknown) => held.reported.push(e),
}));

beforeEach(() => {
  held.reported.length = 0;
});
afterEach(() => vi.restoreAllMocks());

const actions: BarActions = {
  onPrevious: null,
  onNext: null,
  onAccept: () => {},
  onReject: () => {},
  onFlag: () => {},
  flagOpen: false,
  onHelp: () => {},
};

async function barProps(status: "changes" | "errored") {
  const { db, project } = await seededStore();
  await db.insert(builds).values({
    id: "b1",
    projectId: project.id,
    commitSha: "a".repeat(40),
    branch: "feature/x",
    status,
  });
  const build = must((await db.select().from(builds))[0], "the build row");
  return {
    breadcrumbs: null,
    reviewable: status === "changes",
    busy: false,
    error: null,
    actions,
    build,
    snapshot: snapshotView({ diffStatus: "changed" }),
    label: { component: null, story: "Hero", variants: [] },
    position: 1,
    total: 1,
    review: { index: 1, total: 1 },
  };
}

describe("the reason Reject and Accept are blocked", () => {
  test("the server HTML says the page is loading, with both buttons disabled", async () => {
    const host = document.createElement("div");
    host.innerHTML = renderToString(<ViewerBar {...await barProps("changes")} />);
    const bar = within(must(host.querySelector<HTMLElement>("[data-testid=viewer-bar]")));
    expect(bar.getAllByText(LOADING_TEXT).length).toBeGreaterThan(0);
    // The stalled text is in the HTML too: CSS reveals it 8 s on (the e2e spec proves the reveal).
    expect(bar.getByText(STALLED_TEXT)).toBeTruthy();
    for (const name of [/^Reject/, /^Accept/]) {
      for (const button of bar.getAllByRole("button", { name, hidden: true })) {
        expect(button.hasAttribute("disabled")).toBe(true);
        expect(button.getAttribute("aria-describedby")).toBe("decide-note");
      }
    }
  });

  test("a build that takes no decisions says its status in the bar", async () => {
    await render(<ViewerBar {...await barProps("errored")} />);
    const bar = within(screen.getByTestId("viewer-bar"));
    await waitFor(() =>
      expect(bar.getByText("This build is errored; a new build is needed.")).toBeTruthy(),
    );
    expect(bar.queryByText(LOADING_TEXT)).toBeNull();
    // Known on the server and lasting: in the bar's flow, never floated over the pane labels.
    expect(screen.getByTestId("decide-note").matches(".decide-float")).toBe(false);
  });

  test("a live build says nothing once hydrated", async () => {
    await render(<ViewerBar {...await barProps("changes")} />);
    await waitFor(() => expect(screen.queryByText(LOADING_TEXT)).toBeNull());
    expect(screen.getByTestId("decide-note").textContent).toBe("");
  });
});

describe("a refused decision", () => {
  test("shows in the sticky bar, in its flow, and is not reported", async () => {
    const ctx = await context();
    held.store = ctx.deps.store;
    const red = shot({ blocks: [{ x: 8, y: 8, w: 16, h: 12, rgb: RED }] });
    await upload(ctx, { branch: "main", commit: sha(1), shots: [{ name: "home", png: shot() }] });
    const build = await upload(ctx, {
      branch: "feat",
      mergeBase: sha(1),
      commit: sha(2),
      ancestors: [sha(1)],
      shots: [{ name: "home", png: red }],
    });
    const user = must((await ctx.db.select().from(users).where(eq(users.id, ctx.userId)))[0]);
    const data = await snapshotPageFor(ctx.db, user, {
      projectId: ctx.projectId,
      buildId: build.id,
      snapshotId: (await onlyShot(ctx, build)).id,
    });
    expect(data.build.status).toBe("changes");
    vi.spyOn(Route, "useLoaderData").mockReturnValue(data);
    const Page = must(Route.options.component);
    const { user: clicker } = await render(<Page />);
    const bar = screen.getByTestId("viewer-bar");
    const accept = within(bar).getAllByRole("button", { name: /^Accept/ })[0];
    await waitFor(() => expect(accept?.hasAttribute("disabled")).toBe(false));
    await clicker.click(must(accept));
    await waitFor(() => expect(within(bar).getByText("build is errored")).toBeTruthy());
    expect(held.reported).toEqual([]);
    // In flow, not floated: the height the bar publishes as --shot-bar (a ResizeObserver on the
    // bar) then includes the error, so nothing sticks under it. happy-dom measures no height, so
    // the flow is what this layer can prove.
    expect(screen.getByTestId("decide-note").matches(".decide-float")).toBe(false);
  });
});
