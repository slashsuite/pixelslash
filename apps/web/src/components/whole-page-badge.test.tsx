// @vitest-environment happy-dom
import { describe, expect, test, vi } from "vitest";
import type { DiffResult } from "#/db/schema";
import { render, screen } from "#/test/render";
import { snapshotView } from "#/test/snapshot-view";
import { MainGroups } from "./branch-main-groups";
import { GroupSection } from "./commit-review";

vi.mock("#/server/env", () => import("#/test/render").then((m) => m.serverEnv));
vi.mock("#/server/session", () => import("#/test/render").then((m) => m.serverSession));

/**
 * The commit page's rows and the branch page's against-main rows say "Most of the page changed"
 * beside the shot's name, never over its thumbnail, as the build page's card does (shot-card.test.tsx).
 */

/** A change from the top left corner over most of a 200x120 shot. */
const wholePage: DiffResult = {
  changedPixels: 200 * 110,
  antialiasedPixels: 0,
  ignoredPixels: 0,
  ignored: [],
  specks: { count: 0, pixels: 0 },
  regions: [
    { x: 0, y: 0, w: 200, h: 110, changedPixels: 200 * 110, antialiasedPixels: 0, kind: "change" },
  ],
  width: 200,
  height: 120,
  mainWidth: 200,
  mainHeight: 120,
  branchWidth: 200,
  branchHeight: 120,
  sizeChanged: false,
};

const inside = (testId: string) =>
  screen.getByTestId(testId).querySelector('[data-testid="shot-thumb-badge"]');

describe("the whole-page badge on the list rows", () => {
  test("a commit row says it beside the name, not on the thumbnail", async () => {
    const shot = snapshotView({ diffStatus: "changed", diffResult: wholePage });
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
        thumbs={{ [shot.id]: "/shot.png" }}
        focusId={null}
        busy={false}
        onReview={() => {}}
      />,
    );
    expect(inside("commit-row")?.textContent).toBe("Most of the page changed");
    expect(inside("shot-thumb")).toBeNull();
  });

  test("an against-main row says it beside the name, not on the thumbnail", async () => {
    const shot = {
      ...snapshotView({ mainDiffStatus: "changed", mainDiffResult: wholePage }),
      mainGroup: "waiting" as const,
      decision: null,
    };
    await render(
      <MainGroups
        projectId="p1"
        buildId="b1"
        shots={[shot]}
        thumbs={{ [shot.id]: "/shot.png" }}
        reviewable={false}
        onReview={async () => {}}
      />,
    );
    expect(inside("main-row")?.textContent).toBe("Most of the page changed");
    expect(inside("shot-thumb")).toBeNull();
  });
});
