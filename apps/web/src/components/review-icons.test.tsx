// @vitest-environment happy-dom
import { describe, expect, test, vi } from "vitest";
import { must } from "#/test/must";
import { emptyCounts } from "#/db/build-counts";
import { builds } from "#/db/schema";
import { seededStore } from "#/test/store";
import { render, screen } from "#/test/render";
import { snapshotView } from "#/test/snapshot-view";
import { BuildHeader } from "./build-header";
import { GroupSection } from "./commit-review";
import { WaitingStrip } from "./org-projects";
import { ViewerControls } from "./snapshot-controls";
import type { Composition } from "./composition";
import { type BarActions, Decide, FlagButton, HelpButton } from "./snapshot-bar-actions";
import { StatusBadge } from "./ui";

/**
 * The review controls carry the kit's icon beside their words: every labelled control on the
 * snapshot page's bar and toolbar, each action on the build page, the commit page's row decisions
 * and the org page's Review next. The icon is decorative
 * (hidden from assistive tech), so each control keeps the accessible name its words give it.
 * Previous and next keep their arrow glyphs: the kit has no left chevron to pair with the right.
 * The shortcuts button stays a bare "?", and Regenerate and Re-run errored shots stay text: the kit
 * has no help, keyboard, refresh or retry glyph.
 */

// The commit rows' thumbnails import a server function, which loads the Worker's env and session.
vi.mock("#/server/env", () => import("#/test/render").then((m) => m.serverEnv));
vi.mock("#/server/session", () => import("#/test/render").then((m) => m.serverSession));

const noop = () => {};

const COMPOSITION: Composition = {
  library: "Kit",
  gaps: [],
  special: [{ selector: "canvas", reason: "a canvas", box: { x: 0, y: 0, width: 10, height: 10 } }],
};

/** The kit's icon inside `el`: one hidden svg. */
function iconOf(el: HTMLElement): SVGElement | null {
  const svg = el.querySelector("svg");
  return svg && svg.closest('[aria-hidden="true"]') ? svg : null;
}

/** The names in `names` whose button has no icon: empty when every one has. */
function bare(names: string[]): string[] {
  return names.filter((name) => !iconOf(screen.getByRole("button", { name: new RegExp(name) })));
}

describe("icons on the review controls", () => {
  test("the snapshot bar's decisions, and flag", async () => {
    const actions: BarActions = {
      onPrevious: noop,
      onNext: noop,
      onAccept: noop,
      onReject: noop,
      onFlag: noop,
      flagOpen: false,
      onHelp: noop,
    };
    await render(
      <>
        <Decide actions={actions} canDecide why={undefined} />
        <FlagButton actions={actions} />
        <HelpButton actions={actions} />
      </>,
    );
    expect(bare(["^Flag detection$", "^Reject", "^Accept"])).toEqual([]);
    // The kit has no help or keyboard glyph, and a wrong one is worse than none.
    expect(iconOf(screen.getByRole("button", { name: "Keyboard shortcuts" }))).toBeNull();
  });

  test("the toolbar's side panel, highlight and composition toggles", async () => {
    await render(
      <ViewerControls
        mode="side"
        onMode={noop}
        highlight
        onHighlight={noop}
        scale="fit"
        onScale={noop}
        measured
        crop={null}
        composition={COMPOSITION}
        showFindings={false}
        onShowFindings={noop}
        panel={{ shown: true, locked: false, onToggle: noop }}
      />,
    );
    expect(bare(["^Side panel$", "^Highlight on$", "^Composition$"])).toEqual([]);
  });

  test("the build page's review next and accept all", async () => {
    const { db, project } = await seededStore();
    await db.insert(builds).values({
      id: "b1",
      projectId: project.id,
      commitSha: "a".repeat(40),
      branch: "feature/x",
      status: "changes",
    });
    const build = must((await db.select().from(builds))[0], "the build row");
    await render(
      <BuildHeader
        projectId="p1"
        defaultBranch="main"
        build={build}
        snapshots={[]}
        toReview={0}
        reviewable
        onAccept={async () => {}}
        baseline={false}
        expiry={null}
      />,
    );
    expect(bare(["^Review next$", "^Accept all$"])).toEqual([]);
  });

  test("the commit page's reject and accept on a row waiting for a decision", async () => {
    const shot = snapshotView({ diffStatus: "new" });
    await render(
      <GroupSection
        group={{
          projectId: "p1",
          name: "web",
          top: true,
          build: { id: "b1", projectId: "p1", status: "changes", error: null },
          lastBuild: null,
          totals: { changes: 1, waiting: 1, accepted: 0, rejected: 0 },
          snapshots: [shot],
        }}
        thumbs={{}}
        focusId={null}
        busy={false}
        onReview={noop}
      />,
    );
    expect(bare(["^Reject$", "^Accept$"])).toEqual([]);
  });

  test("the org page's review next", async () => {
    const { org, project } = await seededStore();
    const latest = {
      id: "b1",
      branch: "feature/x",
      commitSha: "a".repeat(40),
      prNumber: null,
      status: "changes" as const,
      createdAt: new Date(0),
      total: 1,
      counts: { ...emptyCounts(), toReview: 1 },
    };
    await render(
      <WaitingStrip
        org={{
          ...org,
          projects: [{ ...project, latest, parentName: null }],
          members: [],
          invites: [],
          waiting: 1,
        }}
      />,
    );
    const next = screen.getByRole("link", { name: "Review next" });
    expect(iconOf(next)).not.toBeNull();
  });

  test.each(["changes", "passed", "failed", "errored", "processing", "uploading"])(
    "the %s status pill has an icon and still reads its status",
    async (status) => {
      await render(<StatusBadge status={status} />);
      const pill = screen.getByTestId("build-status");
      expect(iconOf(pill)).not.toBeNull();
      expect(pill.textContent).toBe(status);
    },
  );
});
