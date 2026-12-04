import type { Page } from "@playwright/test";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { expect, expectHydrated, open, test } from "./fixtures";
import { SHA_MAIN, SHA_WORK, uploadBuild } from "./api-upload";
import { png } from "./png";
import { sql } from "./d1";
import { explanationAbove, fitOf, layoutOf, overlayFitOf, panesOf } from "./snapshot-viewer";

/**
 * Fit's size on a wide screen, measured: every shot fills the pane's width at one scale for its
 * pair, up to 6x, side by side and in the overlay; a shot drawn at 1x is left smooth; and a short
 * wide pair stacks so each side gets the whole width. How it looks is the visual job's.
 */

const radioOf = (page: Page) => (name: string) => page.getByRole("radio", { name, exact: true });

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
  // A pair of two widths: the branch is half main's.
  mixed: { main: png(800, 400), branch: changedPair(400, 400).branch },
};

const named = (side: "main" | "branch") =>
  Object.entries(SIZES).map(([name, pair]) => ({ name, png: pair[side] }));

test("at Fit a pair fills the pane's width at one scale, up to 6x", async ({ page, provision }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { token, projectId } = await provision({ org: "Fit Co", project: "fit" });
  await uploadBuild(token, { branch: "main", commitSha: SHA_MAIN }, named("main"));
  const firstBuild = await uploadBuild(
    token,
    { branch: "work", commitSha: SHA_WORK, mergeBaseSha: SHA_MAIN, ancestorShas: [SHA_MAIN] },
    named("branch"),
  );
  const shot = async (name: string, buildId = firstBuild) => {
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
    await radioOf(page)("Overlay").click();
    const overlay = await overlayFitOf(page, "wide");
    // The card's border and the frame's, 1 px each side: the image fills the rest of the column.
    expect(
      Math.abs(overlay.drawn - (overlay.pane - 4)),
      JSON.stringify(overlay),
    ).toBeLessThanOrEqual(0.5);
    await radioOf(page)("Side by side").click();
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

  await test.step("a pair of two widths is drawn at one scale, side by side and in the overlay", async () => {
    const branch = await shot("mixed");
    const main = await fitOf(page, "mixed", "main");
    const pair = JSON.stringify({ main, branch });
    // Main (800 px) fills its pane; the branch (400 px), at the same scale, half of it.
    expect(Math.abs(main.width - main.pane), pair).toBeLessThanOrEqual(2);
    expect(Math.abs(branch.drawn - main.drawn / 2), pair).toBeLessThanOrEqual(1);
    // The overlay draws the branch alone, still at the pair's scale: half the column, less the
    // card's border and the frame's.
    await radioOf(page)("Overlay").click();
    const overlay = await overlayFitOf(page, "mixed");
    expect(
      Math.abs(overlay.drawn - (overlay.pane - 4) / 2),
      JSON.stringify(overlay),
    ).toBeLessThanOrEqual(1);
  });

  await test.step("a small shot is blown up no more than six times, pixelated", async () => {
    const fit = await shot("tiny");
    expect(Math.abs(fit.drawn - 60 * 6), JSON.stringify(fit)).toBeLessThanOrEqual(0.5);
    expect(fit.upscaled).toBe("true");
  });
});

test("at Fit a shot drawn at 1x is left smooth, side by side and in the overlay", async ({
  page,
  provision,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { token, projectId } = await provision({ org: "One Co", project: "one" });
  const shot = async (name: string, buildId: string) => {
    await open(page, `/projects/${projectId}/builds/${buildId}`);
    await page
      .getByRole("link", { name: new RegExp(name, "i") })
      .first()
      .click();
    await expect(page).toHaveURL(/\/snapshots\//);
    await expectHydrated(page);
    await expect(radioOf(page)("Fit")).toHaveAttribute("aria-checked", "true");
  };
  const upload = async (pairs: Record<string, ReturnType<typeof changedPair>>, sha: string) => {
    const side = (s: "main" | "branch") =>
      Object.entries(pairs).map(([name, pair]) => ({ name, png: pair[s] }));
    const base = sha.repeat(40);
    await uploadBuild(token, { branch: "main", commitSha: base }, side("main"));
    const work = String.fromCharCode(sha.charCodeAt(0) + 1).repeat(40);
    return uploadBuild(
      token,
      { branch: `work-${sha}`, commitSha: work, mergeBaseSha: base, ancestorShas: [base] },
      side("branch"),
    );
  };
  // How wide each pane draws a shot as wide as it is: read from a shot wider than either, which
  // fills them.
  const full = await test.step("a wide shot fills the pane and the overlay's column", async () => {
    const buildId = await upload({ wide: SIZES.wide }, "a");
    await shot("wide", buildId);
    const side = (await fitOf(page, "wide")).drawn;
    await radioOf(page)("Overlay").click();
    return {
      side: Math.round(side),
      overlay: Math.round((await overlayFitOf(page, "wide")).drawn),
    };
  });
  // Shots as wide as each pane draws them, so Fit draws them at 1x, to half a px.
  const buildId = await upload(
    { oneside: changedPair(full.side, 400), oneover: changedPair(full.overlay, 400) },
    "c",
  );

  await test.step("side by side", async () => {
    await shot("oneside", buildId);
    const fit = await fitOf(page, "oneside");
    const seen = JSON.stringify({ full, fit });
    expect(Math.abs(fit.drawn - full.side), seen).toBeLessThanOrEqual(0.5);
    expect(fit.upscaled, seen).toBe("false");
  });

  await test.step("in the overlay, whose frame sits in a card", async () => {
    await shot("oneover", buildId);
    await radioOf(page)("Overlay").click();
    const fit = await overlayFitOf(page, "oneover");
    const seen = JSON.stringify({ full, fit });
    expect(Math.abs(fit.drawn - full.overlay), seen).toBeLessThanOrEqual(0.5);
    expect(fit.upscaled, seen).toBe("false");
  });
});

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
    // Which theme the page opened in: the toggle names the other one.
    const startDark =
      (await page.getByRole("button", { name: "Switch to light theme" }).count()) > 0;
    await inOrder(["first", "second"], async (pass) => {
      // The toggle really switched the theme: the second pass measures the other one.
      const dark = (pass === "first") === startDark;
      await expect(theme, `the ${pass} theme`).toHaveAccessibleName(
        `Switch to ${dark ? "light" : "dark"} theme`,
      );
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

  await test.step("a short pair keeps its two columns at 1:1, at Zoom, and with no diff result", async () => {
    await shot("banner");
    const columns = async (why: string) => {
      const panes = await panesOf(page, "banner");
      const seen = `${why}: ${JSON.stringify(panes)}`;
      expect(Math.abs(panes.main.top - panes.branch.top), seen).toBeLessThanOrEqual(1);
      expect(panes.branch.top, seen).toBeLessThan(panes.main.bottom);
    };
    await inOrder(["1:1", "Zoom to change"], async (scale) => {
      await radioOf(page)(scale).click();
      await expect(radioOf(page)(scale)).toHaveAttribute("aria-checked", "true");
      await columns(scale);
      return true;
    });
    // Nothing measured the pair (its diff was never stored): not known to be short, so not stacked.
    const id = new URL(page.url()).pathname.split("/").pop();
    sql(`UPDATE snapshots SET diff_result = NULL WHERE id = '${id}'`);
    await page.reload();
    await expectHydrated(page);
    await expect(radioOf(page)("Fit")).toHaveAttribute("aria-checked", "true");
    await columns("no diff result, at Fit");
  });

  await test.step("a tall pair keeps its two columns", async () => {
    await shot("tall");
    const layout = await layoutOf(page, "tall");
    const seen = JSON.stringify(layout);
    expect(Math.abs(layout.main.top - layout.branch.top), seen).toBeLessThanOrEqual(1);
    expect(layout.branch.width, seen).toBeLessThan(layout.viewer / 2);
  });
});
