// @vitest-environment happy-dom
import { describe, expect, test, vi } from "vitest";
import type { SnapshotView } from "#/db/review";
import type { DiffResult } from "#/db/schema";
import { shotLabeller } from "#/lib/shot-label";
import { render, screen } from "#/test/render";
import { snapshotView } from "#/test/snapshot-view";
import type { Composition } from "./composition";
import { ShotCard, ShotThumb, measured } from "./shot-card";

// The card's flaky-shot badge imports a server function, which loads the Worker's env and session.
vi.mock("#/server/env", () => import("#/test/render").then((m) => m.serverEnv));
vi.mock("#/server/session", () => import("#/test/render").then((m) => m.serverSession));

/**
 * The build page's card for one shot: that it carries a composition shot's findings line, and
 * only when the shot has findings. The wording is `findingsLine`'s (composition.test.tsx).
 */

const composition: Composition = {
  library: "Hack Cove UI",
  gaps: [
    {
      kind: "class",
      selector: "#go",
      tag: "button",
      classes: ["mt-7"],
      style: null,
      box: { x: 10, y: 10, width: 10, height: 10 },
    },
  ],
  special: [],
};

const card = (s: SnapshotView) =>
  render(
    <ShotCard
      projectId="p1"
      buildId="b1"
      shot={s}
      label={shotLabeller([s.name])(s.name)}
      src={undefined}
      baseline={false}
    />,
  );

describe("the build page's card for a composition shot", () => {
  test("states the gaps the shot has", async () => {
    await card(snapshotView({ composition }));
    expect(screen.getByText("1 gap not from Hack Cove UI")).toBeTruthy();
  });

  test("a shot without findings has no findings line", async () => {
    await card(snapshotView({ composition: null }));
    expect(screen.queryByText(/not from Hack Cove UI/)).toBeNull();
  });
});

describe("the build page card's title and chips", () => {
  const names = ["actions-button-with-count", "actions-button-with-label"];
  const labelled = (shared: string[] = []) => {
    const s = snapshotView({
      name: "actions-button-with-count",
      theme: "light",
      viewport: "1280x720",
    });
    return render(
      <ShotCard
        projectId="p1"
        buildId="b1"
        shot={s}
        label={shotLabeller(names)(s.name)}
        src={undefined}
        baseline={false}
        shared={shared}
      />,
    );
  };

  test("the component and the story are one title: the component muted, the story strong", async () => {
    await labelled();
    const title = screen.getByTestId("shot-title");
    expect(title.textContent).toBe("Actions button with Count");
    expect(title.getAttribute("title")).toBe("actions-button-with-count");
    const component = screen.getByTestId("shot-component");
    const story = screen.getByTestId("shot-story");
    expect(component.textContent).toBe("Actions button with");
    expect(story.textContent).toBe("Count");
    expect(title.contains(component)).toBe(true);
    expect(title.contains(story)).toBe(true);
  });

  test("a chip every card shares is left off the card", async () => {
    await labelled(["Desktop 1280x720"]);
    expect(screen.getByTestId("shot-chips").textContent).toBe("Light");
  });

  test("a card with no chip of its own draws no chip row", async () => {
    await labelled(["Light", "Desktop 1280x720"]);
    expect(screen.queryByTestId("shot-chips")).toBeNull();
  });

  test("with nothing shared, every chip is on the card", async () => {
    await labelled();
    expect(screen.getByTestId("shot-chips").textContent).toBe("LightDesktop 1280x720");
  });
});

const approvedEarlier = (mainChangedSince: boolean): SnapshotView["approvedEarlier"] => ({
  snapshotId: "s0",
  buildId: "b0",
  commitSha: "61f0c17000000000000000000000000000000000",
  reviewedBy: "ada",
  reviewedAt: new Date(0),
  defaultBranch: "main",
  mainChangedSince,
});

const unchangedResult: DiffResult = {
  changedPixels: 0,
  antialiasedPixels: 0,
  ignoredPixels: 0,
  ignored: [],
  specks: { count: 0, pixels: 0 },
  regions: [],
  width: 1280,
  height: 640,
  mainWidth: 1280,
  mainHeight: 640,
  branchWidth: 1280,
  branchHeight: 640,
  sizeChanged: false,
};

const approvedLine = (mainChangedSince: boolean) =>
  measured(
    snapshotView({
      diffStatus: "unchanged",
      diffResult: unchangedResult,
      reviewState: "accepted",
      approvedEarlier: approvedEarlier(mainChangedSince),
    }),
    false,
  );

describe("the card line for a shot approved earlier", () => {
  test("ends with 'has changed since' when main moved after the approval", () => {
    expect(approvedLine(true)).toBe(
      "no change since build 61f0c17 · change from main approved by ada · main has changed since",
    );
  });

  test("does not say it when main has not moved", () => {
    expect(approvedLine(false)).toBe(
      "no change since build 61f0c17 · change from main approved by ada",
    );
  });
});

/** A changed result over `regions`, compared at `w`×`h`, the branch image `bw`×`bh`. */
const changedResult = (
  regions: DiffResult["regions"],
  [w, h]: [number, number],
  [bw, bh]: [number, number] = [w, h],
): DiffResult => ({
  ...unchangedResult,
  changedPixels: regions.reduce((sum, r) => sum + r.w * r.h, 0),
  regions,
  width: w,
  height: h,
  mainWidth: w,
  mainHeight: h,
  branchWidth: bw,
  branchHeight: bh,
  sizeChanged: bw !== w || bh !== h,
});

const change = (x: number, y: number, w: number, h: number): DiffResult["regions"][number] => ({
  x,
  y,
  w,
  h,
  changedPixels: w * h,
  antialiasedPixels: 0,
  kind: "change",
});

const thumb = (s: SnapshotView) => render(<ShotThumb shot={s} src="/shot.png" />);
const badge = () => screen.queryByTestId("shot-thumb-badge");
const image = () => screen.queryByTestId("shot-thumb-image");
const crop = () => screen.queryByTestId("shot-thumb-crop");

const cardWithShot = (s: SnapshotView) =>
  render(
    <ShotCard
      projectId="p1"
      buildId="b1"
      shot={s}
      label={shotLabeller([s.name])(s.name)}
      src="/shot.png"
      baseline={false}
    />,
  );

/**
 * "Most of the page changed" sits in the card's chips row, beside the name, and never over the
 * picture, where it covered the shot's own content on a tall, narrow shot.
 */
describe("the build page card's whole-page badge", () => {
  test("a change over most of the page says so in the chips row, not on the thumbnail", async () => {
    await cardWithShot(
      snapshotView({
        diffStatus: "changed",
        diffResult: changedResult([change(0, 0, 200, 100)], [200, 110]),
      }),
    );
    const chips = screen.getByTestId("shot-chips");
    expect(chips.querySelector('[data-testid="shot-thumb-badge"]')?.textContent).toBe(
      "Most of the page changed",
    );
    expect(
      screen.getByTestId("shot-thumb").querySelector('[data-testid="shot-thumb-badge"]'),
    ).toBeNull();
    expect(screen.getAllByTestId("shot-thumb-badge")).toHaveLength(1);
  });

  test("a small change has no badge", async () => {
    await cardWithShot(
      snapshotView({
        diffStatus: "changed",
        diffResult: changedResult([change(600, 400, 40, 30)], [1280, 2000]),
      }),
    );
    expect(badge()).toBeNull();
  });
});

/**
 * The card's thumbnail: never drawn past 1x, never cutting the shot's sides, and its badge
 * true of what it shows. Its three paths: the whole shot (new, or changed with nothing to zoom on),
 * the whole shot for a change over most of the page (its badge is the card's, above), and the crop.
 */
describe("the card thumbnail", () => {
  test("a new shot is the whole shot, with no badge", async () => {
    await thumb(snapshotView({ diffStatus: "new" }));
    // Its drawn size against its natural size is build-page.spec.ts's: a DOM here has no layout.
    expect(image()?.getAttribute("src")).toBe("/shot.png");
    expect(crop()).toBeNull();
    expect(badge()).toBeNull();
  });

  test("a change over most of the page shows the whole shot, and no badge on it", async () => {
    await thumb(
      snapshotView({
        diffStatus: "changed",
        diffResult: changedResult([change(0, 0, 200, 100)], [200, 110]),
      }),
    );
    expect(image()?.getAttribute("src")).toBe("/shot.png");
    expect(crop()).toBeNull();
    expect(badge()).toBeNull();
  });

  test("a crop is capped at its window's size and never carries the whole-page badge", async () => {
    await thumb(
      snapshotView({
        diffStatus: "changed",
        diffResult: changedResult([change(600, 400, 40, 30)], [1280, 2000]),
      }),
    );
    const svg = crop();
    // changeCrop pads the region by 24 px on each side: 88 x 78, narrower than 16:10, so the window.
    expect(svg?.getAttribute("viewBox")).toBe("0 0 88 78");
    expect(svg?.style.maxWidth).toBe("88px");
    expect(svg?.style.maxHeight).toBe("78px");
    expect(badge()).toBeNull();
    expect(image()).toBeNull();
  });

  test("a 36 px tall pill strip keeps its whole strip, inside the branch image", async () => {
    // 408x36 compared, 422x36 on the branch, one change across the pills: the window is the whole
    // compared strip at 1x, a 36 px band centred in the 16:10 box.
    await thumb(
      snapshotView({
        diffStatus: "changed",
        diffResult: changedResult([change(9, 8, 399, 20)], [408, 36], [422, 36]),
      }),
    );
    const svg = crop();
    expect(svg?.getAttribute("viewBox")).toBe("0 0 408 36");
    expect(svg?.style.maxHeight).toBe("36px");
    const inner = svg?.querySelector("svg");
    expect(inner?.getAttribute("viewBox")).toBe("0 0 408 36");
    expect(inner?.querySelector("image")?.getAttribute("width")).toBe("422");
    expect(badge()).toBeNull();
  });
});

const tallCard = (s: SnapshotView, { src }: { src: string | undefined } = { src: "/s.png" }) =>
  render(
    <ShotCard
      projectId="p1"
      buildId="b1"
      shot={s}
      label={shotLabeller([s.name])(s.name)}
      src={src}
      baseline={false}
    />,
  );

describe("a very tall whole shot on the build card", () => {
  test("shows its top at the card's width, never past 1x, and says so beside the name", async () => {
    await tallCard(snapshotView({ imageSize: { width: 1280, height: 8000 } }));
    const box = screen.getByTestId("shot-thumb");
    expect(box.dataset["crop"]).toBe("top");
    expect(screen.getByTestId("shot-thumb-image").style.maxWidth).toBe("1280px");
    const cue = screen.getByTestId("shot-thumb-tall");
    expect(cue.textContent).toBe("Top of a tall shot");
    expect(screen.getByTestId("shot-chips").contains(cue)).toBe(true);
    expect(box.contains(cue)).toBe(false);
  });

  test("a short or square whole shot is drawn whole, with no cue", async () => {
    await tallCard(snapshotView({ imageSize: { width: 800, height: 800 } }));
    expect(screen.getByTestId("shot-thumb").dataset["crop"]).toBeUndefined();
    expect(screen.queryByTestId("shot-thumb-tall")).toBeNull();
  });

  test("a shot with no stored or measured size keeps today's whole shot", async () => {
    await tallCard(snapshotView({ imageSize: null, diffResult: null }));
    expect(screen.getByTestId("shot-thumb").dataset["crop"]).toBeUndefined();
    expect(screen.queryByTestId("shot-thumb-tall")).toBeNull();
  });

  test("a card with no picture names no cut", async () => {
    await tallCard(snapshotView({ imageSize: { width: 1280, height: 8000 } }), { src: undefined });
    expect(screen.queryByTestId("shot-thumb-tall")).toBeNull();
  });

  test("a list row's thumbnail, without the build card's prop, keeps the whole shot", async () => {
    await render(
      <ShotThumb shot={snapshotView({ imageSize: { width: 1280, height: 8000 } })} src="/s.png" />,
    );
    expect(screen.getByTestId("shot-thumb").dataset["crop"]).toBeUndefined();
  });
});
