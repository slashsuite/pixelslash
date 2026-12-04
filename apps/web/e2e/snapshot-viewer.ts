import { expect, type Page } from "@playwright/test";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";

/** Opens one of the side panel's disclosures ("Details" or "Tools") unless it is open already. */
export async function openSection(page: Page, name: "Details" | "Tools") {
  await showPanel(page);
  const toggle = page.getByRole("button", { name, exact: true });
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
}

/**
 * Opens the side panel when it is folded away: at Fit, side by side, on a wide screen, the page
 * gives the panes the whole width and the panel waits behind its toggle (PS-410).
 */
export async function showPanel(page: Page) {
  // The highlight switch is on every compare screen: once it is there the page has settled, so a
  // missing panel toggle means the panel is not foldable (a phone, or 1:1) rather than not drawn yet.
  await expect(highlightToggle(page)).toBeVisible();
  const toggle = page.getByRole("button", { name: "Side panel", exact: true });
  if ((await toggle.count()) === 0) return;
  await expect(toggle).toBeEnabled();
  if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
}

/**
 * The highlight toggle: on when a shot opens on a pair with measured regions, off on one with none,
 * and its label says which it is.
 */
export const highlightToggle = (page: Page) =>
  page.getByRole("button", { name: /^Highlight (on|off)$/ });

/**
 * The measured regions drawn over a pane: an `img` named "Measured regions", there only while the
 * highlight is on. `exact`, because the overlay's picture is named "<shot> with measured regions".
 */
export const regionBoxes = (page: Page) =>
  page.getByRole("img", { name: "Measured regions", exact: true });

/**
 * The pane framed on the change. Zoom changes only the framing, and `data-scale` on the viewport is
 * the one state it exposes; no lower layer renders the viewport (`src/components/snapshot-frame.tsx`).
 */
const zoomed = (page: Page) =>
  // oxlint-disable-next-line playwright/no-raw-locators -- zoom has no role, name or text of its own: data-scale is its only state, and a test id would be product markup
  page.locator('[data-scale="zoom"]');

/**
 * On the first changed shot at 1440×900: the decision stays on screen in every view mode, the
 * highlight (on at load) and zoom act on the stored regions, an off stays off across a mode and a
 * scale, and `?` lists the keys. Leaves the page at Fit, highlight on, side by side, the side panel open.
 */
export async function checkSnapshotViewer(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await showPanel(page);
  await expect(page.getByTestId("review-position")).toHaveText("change 1 of 3");
  await expect(page.getByTestId("color-scheme")).toContainText("prefers-color-scheme:");

  const accept = page.getByRole("button", { name: "Accept", exact: true });
  const reject = page.getByRole("button", { name: "Reject", exact: true });
  await inOrder(["Overlay", "Slider", "Side by side"], async (mode) => {
    await page.getByRole("radio", { name: mode, exact: true }).click();
    await expect(accept).toBeInViewport();
    await expect(reject).toBeInViewport();
    return true;
  });

  // The highlight is one switch for every mode, on as the changed shot opens.
  await expect(highlightToggle(page)).toHaveAttribute("aria-pressed", "true");
  await expect(highlightToggle(page)).toHaveText("Highlight on");
  await expect(regionBoxes(page).first()).toBeVisible();
  await highlightToggle(page).click();
  await expect(highlightToggle(page)).toHaveText("Highlight off");
  await expect(regionBoxes(page)).toHaveCount(0);
  // An off is the reviewer's, so another mode or scale keeps it: read in each, not only on return.
  await inOrder(["Overlay", "1:1", "Side by side", "Fit"], async (name) => {
    await page.getByRole("radio", { name, exact: true }).click();
    await expect(highlightToggle(page), `off at ${name}`).toHaveAttribute("aria-pressed", "false");
    await expect(regionBoxes(page)).toHaveCount(0);
    return true;
  });
  await highlightToggle(page).click();
  await expect(regionBoxes(page).first()).toBeVisible();

  await page.getByRole("radio", { name: "Zoom to change" }).click();
  await expect(zoomed(page).first()).toBeVisible();
  await page.getByRole("radio", { name: "Fit", exact: true }).click();
  await expect(zoomed(page)).toHaveCount(0);

  // `?` opens the list of keys; Esc closes it and the keys work again.
  await page.getByRole("heading", { level: 1 }).click();
  await page.keyboard.press("?");
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(help).toBeVisible();
  await expect(help).toContainText("Next shot");
  await expect(help).toContainText("Reject this shot");
  // Under the list no key walks or decides, even with focus off its buttons.
  const position = await page.getByTestId("position").textContent();
  await help.getByRole("heading").click();
  await page.keyboard.press("j");
  await expect(page.getByTestId("position")).toHaveText(position ?? "");
  await page.keyboard.press("Escape");
  await expect(help).toBeHidden();
}

/**
 * Overlay then slider on the changed shot, each captured: the boxes come from the stored regions,
 * drawn as the shot opens, and the divider takes a value.
 */
export async function walkViewModes(
  page: Page,
  capture: (page: Page, name: string) => Promise<void>,
) {
  await page.getByRole("radio", { name: "Overlay" }).click();
  await expect(highlightToggle(page)).toHaveText("Highlight on");
  await expect(regionBoxes(page).first()).toBeVisible();
  await capture(page, "04-snapshot-overlay");

  await page.getByRole("radio", { name: "Slider" }).click();
  await page.getByLabel("Compare position").fill("70");
  await expect(page.getByLabel("Compare position")).toHaveValue("70");
  await capture(page, "05-snapshot-slider");
}

/** Two drawn frames: by then a ResizeObserver has reported, so `data-upscaled` is current. */
const observed = (page: Page) =>
  page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );

/**
 * One pane of shot `name` at Fit (the branch's unless `side` is "main"): the pane's width, the
 * fitted box and the image's drawn width and height, in CSS px.
 */
export async function fitOf(page: Page, name: string, side: "main" | "branch" = "branch") {
  const alt = side === "main" ? `${name} on main` : `${name} on the branch`;
  const image = page.getByRole("img", { name: alt, exact: true });
  await expect(image).toBeVisible();
  await observed(page);
  return image.evaluate((img) => {
    const fit = img.closest<HTMLElement>('[data-scale="fit"]');
    const pane = img.closest("figure");
    if (!fit || !pane) throw new Error("the image is not in a fitted pane of the viewer");
    const { width, height } = fit.getBoundingClientRect();
    const drawn = img.getBoundingClientRect();
    return {
      pane: pane.getBoundingClientRect().width,
      width,
      height,
      drawn: drawn.width,
      drawnHeight: drawn.height,
      upscaled: fit.dataset["upscaled"],
    };
  });
}

/**
 * Shot `name` in the overlay at Fit: the width of what holds the fitted box (the viewer's column),
 * the fitted box and the image's drawn width, in CSS px. The overlay draws one picture, the
 * branch's, inside a card and with no pane round it.
 */
export async function overlayFitOf(page: Page, name: string) {
  const image = page.getByRole("img", { name: `${name} with measured regions`, exact: true });
  await expect(image).toBeVisible();
  await observed(page);
  return image.evaluate((img) => {
    const fit = img.closest<HTMLElement>('[data-scale="fit"]');
    const column = fit?.parentElement;
    if (!fit || !column) throw new Error("the image is not in a fitted overlay");
    return {
      pane: column.getBoundingClientRect().width,
      width: fit.getBoundingClientRect().width,
      drawn: img.getBoundingClientRect().width,
      upscaled: fit.dataset["upscaled"],
    };
  });
}

/** The tops, bottoms and widths of the Main and Branch panes of shot `name` (the figures round its images), in CSS px. */
export async function panesOf(page: Page, name: string) {
  await page.evaluate(() => window.scrollTo(0, 0));
  const pane = async (alt: string) => {
    const image = page.getByRole("img", { name: alt, exact: true });
    await expect(image).toBeVisible();
    return image.evaluate((img) => {
      const figure = img.closest("figure");
      if (!figure) throw new Error("the image is not in a pane");
      const { top, bottom, width } = figure.getBoundingClientRect();
      return { top, bottom, width };
    });
  };
  return { main: await pane(`${name} on main`), branch: await pane(`${name} on the branch`) };
}

/**
 * The panes of shot `name` at Fit, side by side (`panesOf`), the viewer's width, and the empty band
 * under the page's content at the top of the page: the viewport's height less the viewer's bottom,
 * in CSS px. The side panel must be folded away, as it is at Fit: its column stretches to the
 * page's height, so with it open the band would measure the column, not the content.
 */
export async function layoutOf(page: Page, name: string) {
  await expect(
    page.getByRole("button", { name: "Side panel", exact: true }),
    "the side panel is folded at Fit",
  ).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("complementary", { name: "Review panel" })).toHaveCount(0);
  const { main, branch } = await panesOf(page, name);
  const { viewer, band } = await page.evaluate(() => {
    const section = document.querySelector('section[aria-label="Snapshot viewer"]');
    if (!section) throw new Error("no viewer on the page");
    const { width, bottom } = section.getBoundingClientRect();
    return { viewer: width, band: window.innerHeight - Math.min(bottom, window.innerHeight) };
  });
  return { main, branch, viewer, band };
}

/**
 * The explanation is on the first screen, directly above the viewer: its section is in the viewport
 * and ends before the viewer starts.
 */
export async function explanationAbove(page: Page) {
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
