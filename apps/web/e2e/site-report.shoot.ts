import { readFile } from "node:fs/promises";
import type { Locator } from "@playwright/test";
import { expect, expectHydrated, open, test } from "./fixtures";
import { uploadBuild } from "./api-upload";
import { sql } from "./d1";
import { highlightToggle, showPanel } from "./snapshot-viewer";

/**
 * The review app's compare view of one changed shot, saved as the site's `report.png`. The shots are
 * the CLI's own of `fixtures/pages/live.html` (Main) and `local.html` (Branch), so the page shows the
 * run `report.json` describes. `scripts/site-images/report.ts` runs this through `playwright.site-report.config.ts`
 * and names the files in the env.
 */

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set: run scripts/site-images/report.ts`);
  return value;
};

// Fixed, so the page reads the same on every run.
const SHA_MAIN = "4f1c2e9a7b3d5c8e0a1f2b3c4d5e6f7a8b9c0d1e";
const SHA_BRANCH = "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d";

// 1280x800 in the review app's default light theme, at 2x like the site's other images.
test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: "light" });

/**
 * The space kept above the decision row and below the outlined region, in CSS px: less than the gap
 * up to the badges over the row, so none of them is cut in half.
 */
const PAD = 8;

/** Where an element, or the first `selector` inside it, is on the page, in CSS px. */
async function rectOf(locator: Locator, selector?: string) {
  await expect(locator).toBeVisible();
  const rect = await locator.evaluate((el, inner) => {
    const target = inner ? el.querySelector(inner) : el;
    if (!target) return null;
    const { x, y, width, height } = target.getBoundingClientRect();
    return { x, y, width, height };
  }, selector);
  if (!rect) throw new Error(`nothing matches ${selector} to measure`);
  return rect;
}

test("the compare view of the changed checkout shot", async ({ page, provision }) => {
  const main = await readFile(env("PIXELSLASH_SITE_REPORT_MAIN"));
  const branch = await readFile(env("PIXELSLASH_SITE_REPORT_BRANCH"));
  const changedPixels = Number(env("PIXELSLASH_SITE_REPORT_CHANGED_PIXELS"));
  const { token, orgId, projectId } = await provision({ project: "checkout" });
  const viewport = "1280x720";
  await uploadBuild(token, { branch: "main", commitSha: SHA_MAIN }, [
    { name: "cart", png: main, viewport },
  ]);
  const buildId = await uploadBuild(
    token,
    {
      branch: "feat/promo-code",
      commitSha: SHA_BRANCH,
      mergeBaseSha: SHA_MAIN,
      ancestorShas: [SHA_MAIN],
    },
    [{ name: "cart", png: branch, viewport }],
  );
  // `provision` suffixes the org's name, and the stub's user reads as a test account in the header:
  // name both for the page. This D1 is the run's own.
  sql(
    [
      `UPDATE orgs SET name = 'Acme' WHERE id = '${orgId}'`,
      "UPDATE users SET login = 'jordan-lee', name = 'Jordan Lee' WHERE login = 'e2e-octocat'",
    ].join(";\n"),
  );
  await open(page, `/projects/${projectId}/builds/${buildId}`);
  await page.getByTestId("snapshot-row").first().getByRole("link").click();
  await expect(page).toHaveURL(/\/snapshots\//);
  await expectHydrated(page);
  // The review app's own diff counted what the CLI run did, so report.json describes this page.
  await showPanel(page);
  await expect(page.getByTestId("changed-px")).toHaveText(
    new RegExp(`^${changedPixels.toLocaleString("en-US")} \\(`),
  );
  const panel = page.getByRole("button", { name: "Side panel", exact: true });
  await panel.click();
  await expect(panel).toHaveAttribute("aria-pressed", "false");
  // No hover or focus ring left on it in the shot.
  await page.mouse.move(0, 0);
  await panel.blur();
  // Each pane at the shot's own pixels, side by side, so the change is not shrunk to fit.
  await page.getByRole("radio", { name: "Side by side", exact: true }).click();
  await page.getByRole("radio", { name: "1:1", exact: true }).click();
  await expect(page.getByRole("radio", { name: "1:1", exact: true })).toBeChecked();
  // The page opens with the measured region drawn on the shot.
  await expect(highlightToggle(page)).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.getByRole("img", { name: "Measured regions", exact: true }).first(),
  ).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // Both panes' pictures drawn, not just their frames.
  const images = page.getByRole("main").getByRole("img", { name: /^cart / });
  await expect(images.first()).toBeVisible();
  await page.waitForFunction(() =>
    [...document.querySelectorAll("main img")].every(
      (img) => img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0,
    ),
  );
  await page.evaluate(() => window.scrollTo(0, 0));
  // The picture is the decision and the change: from the top of the Reject and Accept row down to
  // just below the outlined region, across the content's whole width.
  const accept = await rectOf(page.getByRole("button", { name: "Accept", exact: true }));
  const content = await rectOf(page.getByRole("main"));
  const region = await rectOf(
    page.getByRole("img", { name: "Measured regions", exact: true }).first(),
    'rect[data-kind="change"]',
  );
  const top = accept.y - PAD;
  const clip = {
    x: content.x,
    y: top,
    width: content.width,
    height: region.y + region.height + PAD - top,
  };
  // At 1:1 the change reads at its own size: a quarter of the picture's width at least.
  expect(region.width / clip.width).toBeGreaterThanOrEqual(0.25);
  // A transition still running (the toggles' colours) would differ from run to run: finish it.
  await page.screenshot({
    path: env("PIXELSLASH_SITE_REPORT_OUT"),
    animations: "disabled",
    caret: "hide",
    clip,
  });
});
