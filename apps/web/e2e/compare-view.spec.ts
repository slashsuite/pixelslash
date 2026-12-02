import type { Page } from "@playwright/test";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { expect, expectHydrated, open, test } from "./fixtures";
import { SHA_MAIN, SHA_WORK, uploadBuild } from "./api-upload";
import { png } from "./png";
import { fitOf, highlightToggle, regionBoxes } from "./snapshot-viewer";

/**
 * The compare view of one changed shot, on a wide screen: the counters, the highlight that is on as
 * a changed shot opens and off on an unchanged one, the explanation above the viewer, the mode
 * picker across a theme toggle, the overlay's opacity range, and the side panel that folds away at
 * Fit, side by side, and comes back for a flag. Then Fit's size, measured: every shot fills the
 * pane's width at one scale for its pair, up to 6x, and the controls row stays inside its edge. How
 * each part looks is the visual job's; the overlay's opacity style is `snapshot-overlay.test.tsx`'s.
 * The phone width is the page loop's (`pages.spec.ts`).
 */

const MAIN = png(1300, 500);
const BRANCH = png(1300, 500, [{ x: 100, y: 100, w: 400, h: 200, rgb: [220, 30, 30] }]);

/**
 * The explanation is on the first screen, directly above the viewer: its section is in the viewport
 * and ends before the viewer starts.
 */
async function explanationAbove(page: Page) {
  const explanation = page.getByTestId("ai-explanation");
  await expect(explanation).toBeInViewport();
  const before = await explanation.evaluate((section) => {
    const viewer = document.querySelector('section[aria-label="Snapshot viewer"]');
    if (!viewer) throw new Error("no viewer on the page");
    // Neither holds the other, so the position is "following" alone.
    return section.compareDocumentPosition(viewer) === Node.DOCUMENT_POSITION_FOLLOWING;
  });
  expect(before, "the explanation comes before the viewer").toBe(true);
}

const radioOf = (page: Page) => (name: string) => page.getByRole("radio", { name, exact: true });

/** At Fit, side by side, the panel folds away behind its toggle; anywhere else it is always there. */
async function panelFoldsAtFit(page: Page) {
  const radio = radioOf(page);
  const panel = page.getByRole("complementary", { name: "Review panel" });
  const panelToggle = page.getByRole("button", { name: "Side panel", exact: true });
  await radio("Side by side").click();
  await radio("Fit").click();
  await expect(panel).toHaveCount(0);
  await expect(panelToggle).toHaveAttribute("aria-pressed", "false");
  await panelToggle.click();
  await expect(panel).toBeVisible();
  await expect(panelToggle).toHaveAttribute("aria-pressed", "true");
  await panelToggle.click();
  await expect(panel).toHaveCount(0);
  // Off Fit, or off side by side, the panel is always there and there is nothing to toggle.
  await radio("1:1").click();
  await expect(panel).toBeVisible();
  await expect(panelToggle).toHaveCount(0);
  await radio("Fit").click();
  await expect(panel).toHaveCount(0);
  await radio("Overlay").click();
  await expect(panel).toBeVisible();
  await radio("Side by side").click();
  await expect(panel).toHaveCount(0);
}

test("review one changed shot: counters, highlight, modes, overlay, the folding panel and a flag", async ({
  page,
  provision,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { token, projectId } = await provision({ org: "Compare Co", project: "compare" });
  await uploadBuild(token, { branch: "main", commitSha: SHA_MAIN }, [
    { name: "hero", png: MAIN },
    { name: "footer", png: MAIN },
  ]);
  const buildId = await uploadBuild(
    token,
    { branch: "work", commitSha: SHA_WORK, mergeBaseSha: SHA_MAIN, ancestorShas: [SHA_MAIN] },
    [
      { name: "hero", png: BRANCH },
      { name: "footer", png: MAIN },
    ],
  );
  const radio = radioOf(page);
  const panel = page.getByRole("complementary", { name: "Review panel" });
  const panelToggle = page.getByRole("button", { name: "Side panel", exact: true });
  const theme = page.getByRole("button", { name: /^Switch to (dark|light) theme$/ });

  await test.step("open the changed shot from its build", async () => {
    await open(page, `/projects/${projectId}/builds/${buildId}`);
    await page.getByRole("link", { name: /hero/i }).first().click();
    await expect(page).toHaveURL(/\/snapshots\//);
    await expectHydrated(page);
    await expect(page.getByText("change 1 of 1", { exact: true })).toBeVisible();
    await expect(page.getByText("shot 1 of 2", { exact: true })).toBeVisible();
  });

  await test.step("the panel states the share of changed pixels", async () => {
    // At Fit, side by side, the panel starts folded: open it, read the share, fold it again.
    await panelToggle.click();
    // 400 x 200 changed px of the 1300 x 500 compared area: 12.3%.
    await expect(panel.getByTestId("changed-px")).toHaveText(/^[\d,]+ \(12\.3%\)$/);
    await panelToggle.click();
    await expect(panel).toHaveCount(0);
  });

  await test.step("the change is drawn and explained as the shot opens, with no click", async () => {
    const highlight = highlightToggle(page);
    await expect(highlight).toHaveAttribute("aria-pressed", "true");
    await expect(highlight).toHaveText("Highlight on");
    await expect(regionBoxes(page).first()).toBeVisible();
    // The panel is folded; the explanation sits above the viewer all the same.
    await expect(panel).toHaveCount(0);
    await explanationAbove(page);
  });

  await test.step("the chosen mode stays checked, also across a theme toggle", async () => {
    await inOrder(["Slider", "Overlay", "Side by side"], async (mode) => {
      await radio(mode).click();
      await expect(radio(mode)).toHaveAttribute("aria-checked", "true");
      await inOrder(
        ["Side by side", "Overlay", "Slider"].filter((m) => m !== mode),
        async (other) => {
          await expect(radio(other)).toHaveAttribute("aria-checked", "false");
          return true;
        },
      );
      await theme.click();
      await expect(radio(mode)).toHaveAttribute("aria-checked", "true");
      await theme.click();
      await expect(radio(mode)).toHaveAttribute("aria-checked", "true");
      return true;
    });
  });

  await test.step("the overlay's opacity range starts at half and takes a value", async () => {
    await radio("Overlay").click();
    const range = page.getByLabel("Overlay opacity");
    await expect(range).toHaveValue("50");
    await range.fill("20");
    await expect(range).toHaveValue("20");
  });

  await test.step("at Fit, side by side, the panel folds away behind its toggle", async () => {
    await panelFoldsAtFit(page);
  });

  await test.step("flagging a detection opens the folded panel for its form", async () => {
    await page.getByRole("button", { name: "Flag detection" }).click();
    await expect(panel).toBeVisible();
    await expect(panelToggle).toBeDisabled();
  });

  await test.step("the unchanged shot opens plain, the highlight off", async () => {
    await open(page, `/projects/${projectId}/builds/${buildId}?tab=unchanged`);
    await page.getByRole("button", { name: /unchanged shots? (is|are) folded away/ }).click();
    await page
      .getByRole("link", { name: /footer/i })
      .first()
      .click();
    await expect(page).toHaveURL(/\/snapshots\//);
    await expectHydrated(page);
    await expect(highlightToggle(page)).toHaveAttribute("aria-pressed", "false");
    await expect(highlightToggle(page)).toHaveText("Highlight off");
    await expect(regionBoxes(page)).toHaveCount(0);
  });
});

/** Main is plain; the branch moves a block, so each shot has a stored result with its size. */
const changedPair = (width: number, height: number) => ({
  main: png(width, height),
  branch: png(width, height, [{ x: 0, y: 0, w: 8, h: 8, rgb: [220, 30, 30] }]),
});

const SIZES = {
  tall: changedPair(400, 1600),
  wide: changedPair(1300, 500),
  tiny: changedPair(60, 30),
  // A full page that grew: the branch is 400 px taller than main.
  grown: { main: png(400, 1200), branch: changedPair(400, 1600).branch },
};

const named = (side: "main" | "branch") =>
  Object.entries(SIZES).map(([name, pair]) => ({ name, png: pair[side] }));

test("at Fit a pair fills the pane's width at one scale, up to 6x", async ({ page, provision }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { token, projectId } = await provision({ org: "Fit Co", project: "fit" });
  await uploadBuild(token, { branch: "main", commitSha: SHA_MAIN }, named("main"));
  const buildId = await uploadBuild(
    token,
    { branch: "work", commitSha: SHA_WORK, mergeBaseSha: SHA_MAIN, ancestorShas: [SHA_MAIN] },
    named("branch"),
  );
  const shot = async (name: string) => {
    await open(page, `/projects/${projectId}/builds/${buildId}`);
    await page
      .getByRole("link", { name: new RegExp(name, "i") })
      .first()
      .click();
    await expect(page).toHaveURL(/\/snapshots\//);
    await expectHydrated(page);
    await expect(radioOf(page)("Fit")).toHaveAttribute("aria-checked", "true");
    return fitOf(page, name);
  };

  await test.step("a tall shot fills the pane's width and scrolls, its explanation above it", async () => {
    const fit = await shot("tall");
    expect(Math.abs(fit.width - fit.pane), JSON.stringify(fit)).toBeLessThanOrEqual(2);
    // Not shrunk to the screen: a 400x1600 shot drawn at the pane's width runs past the fold.
    expect(fit.drawnHeight, JSON.stringify(fit)).toBeGreaterThan(900);
    await explanationAbove(page);
  });

  await test.step("a wide shot fills the pane's width, its explanation above it", async () => {
    const fit = await shot("wide");
    expect(Math.abs(fit.width - fit.pane), JSON.stringify(fit)).toBeLessThanOrEqual(2);
    await explanationAbove(page);
  });

  await test.step("a pair of one width and two heights is drawn at one scale", async () => {
    const branch = await shot("grown");
    const main = await fitOf(page, "grown", "main");
    const pair = JSON.stringify({ main, branch });
    // Both are 400 px wide: one scale draws them the same width, each filling its pane, and keeps
    // their heights in the shots' own 1200:1600.
    expect(Math.abs(main.drawn - branch.drawn), pair).toBeLessThanOrEqual(2);
    expect(Math.abs(branch.width - branch.pane), pair).toBeLessThanOrEqual(2);
    expect(Math.abs(main.drawnHeight / branch.drawnHeight - 0.75), pair).toBeLessThanOrEqual(0.01);
  });

  await test.step("a small shot is blown up no more than six times, pixelated", async () => {
    const fit = await shot("tiny");
    expect(Math.abs(fit.drawn - 60 * 6), JSON.stringify(fit)).toBeLessThanOrEqual(0.5);
    expect(fit.upscaled).toBe("true");
  });
});

/**
 * The tops and bottoms of the Main and Branch panes of shot `name` (the figures round its images),
 * and the empty band under the page's content at the top of the page: the viewport's height less
 * the lowest bottom of the viewer and the side panel, in CSS px.
 */
async function layoutOf(page: Page, name: string) {
  await page.evaluate(() => window.scrollTo(0, 0));
  const pane = (alt: string) =>
    page.getByRole("img", { name: alt, exact: true }).evaluate((img) => {
      const figure = img.closest("figure");
      if (!figure) throw new Error("the image is not in a pane");
      const { top, bottom, width } = figure.getBoundingClientRect();
      return { top, bottom, width };
    });
  const main = await pane(`${name} on main`);
  const branch = await pane(`${name} on the branch`);
  const { viewer, band } = await page.evaluate(() => {
    const parts = [
      document.querySelector('section[aria-label="Snapshot viewer"]'),
      document.querySelector('[aria-label="Review panel"]'),
    ].flatMap((part) => (part ? [part.getBoundingClientRect()] : []));
    const lowest = Math.max(...parts.map((rect) => rect.bottom));
    return {
      viewer: parts[0]?.width ?? 0,
      band: window.innerHeight - Math.min(lowest, window.innerHeight),
    };
  });
  return { main, branch, viewer, band };
}

test("at Fit a short wide pair stacks and fills the screen, light and dark", async ({
  page,
  provision,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { token, projectId } = await provision({ org: "Short Co", project: "short" });
  // A short wide strip, as a changed toolbar or banner is, and a tall page beside it.
  const pairs = { banner: changedPair(604, 62), tall: changedPair(400, 1600) };
  const side = (s: "main" | "branch") =>
    Object.entries(pairs).map(([name, pair]) => ({ name, png: pair[s] }));
  await uploadBuild(token, { branch: "main", commitSha: SHA_MAIN }, side("main"));
  const buildId = await uploadBuild(
    token,
    { branch: "work", commitSha: SHA_WORK, mergeBaseSha: SHA_MAIN, ancestorShas: [SHA_MAIN] },
    side("branch"),
  );
  const shot = async (name: string) => {
    await open(page, `/projects/${projectId}/builds/${buildId}`);
    await page
      .getByRole("link", { name: new RegExp(name, "i") })
      .first()
      .click();
    await expect(page).toHaveURL(/\/snapshots\//);
    await expectHydrated(page);
    await expect(radioOf(page)("Fit")).toHaveAttribute("aria-checked", "true");
  };

  await test.step("a short pair stacks, each side wider than half the viewer", async () => {
    await shot("banner");
    const theme = page.getByRole("button", { name: /^Switch to (dark|light) theme$/ });
    await inOrder(["first", "second"], async (pass) => {
      const layout = await layoutOf(page, "banner");
      const seen = `the ${pass} theme: ${JSON.stringify(layout)}`;
      expect(layout.branch.top, seen).toBeGreaterThanOrEqual(layout.main.bottom);
      expect(layout.main.width, seen).toBeGreaterThan(layout.viewer / 2);
      expect(layout.branch.width, seen).toBeGreaterThan(layout.viewer / 2);
      // Under a third of the screen is left empty below the pair.
      expect(layout.band, seen).toBeLessThan(300);
      test.info().annotations.push({
        type: "band",
        description: `${pass} theme: ${Math.round(layout.band)} px`,
      });
      await theme.click();
      return true;
    });
  });

  await test.step("a tall pair keeps its two columns", async () => {
    await shot("tall");
    const layout = await layoutOf(page, "tall");
    const seen = JSON.stringify(layout);
    expect(Math.abs(layout.main.top - layout.branch.top), seen).toBeLessThanOrEqual(1);
    expect(layout.branch.width, seen).toBeLessThan(layout.viewer / 2);
  });
});

/**
 * How far the controls row reaches past its own right edge, or the viewer's, in px (0 or less:
 * inside). The row is the nearest box round the scale picker that also holds the highlight toggle.
 */
const controlsOverflow = (page: Page) =>
  page.getByRole("radio", { name: "Zoom to change" }).evaluate((zoom) => {
    let row = zoom.parentElement;
    while (row && !row.querySelector("button[aria-pressed]")) row = row.parentElement;
    const viewer = zoom.closest('section[aria-label="Snapshot viewer"]');
    if (!row || !viewer) throw new Error("no controls row holds the scale and the highlight");
    const edge = Math.min(row.getBoundingClientRect().right, viewer.getBoundingClientRect().right);
    const controls = [...row.querySelectorAll("button, label")];
    return Math.max(...controls.map((control) => control.getBoundingClientRect().right - edge));
  });

test("the viewer's controls stay inside their row, light and dark", async ({ page, provision }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { token, projectId } = await provision({ org: "Row Co", project: "row" });
  await uploadBuild(token, { branch: "main", commitSha: SHA_MAIN }, [{ name: "hero", png: MAIN }]);
  const buildId = await uploadBuild(
    token,
    { branch: "work", commitSha: SHA_WORK, mergeBaseSha: SHA_MAIN, ancestorShas: [SHA_MAIN] },
    [{ name: "hero", png: BRANCH }],
  );
  await open(page, `/projects/${projectId}/builds/${buildId}`);
  await page.getByRole("link", { name: /hero/i }).first().click();
  await expectHydrated(page);
  const theme = page.getByRole("button", { name: /^Switch to (dark|light) theme$/ });
  const panelToggle = page.getByRole("button", { name: "Side panel", exact: true });
  await inOrder(["first", "second"], async (pass) => {
    expect(await controlsOverflow(page), `the ${pass} theme`).toBeLessThanOrEqual(0);
    // The panel opened beside the panes narrows the row the most.
    await panelToggle.click();
    expect(await controlsOverflow(page), `the ${pass} theme, panel open`).toBeLessThanOrEqual(0);
    await panelToggle.click();
    await theme.click();
    return true;
  });
});
