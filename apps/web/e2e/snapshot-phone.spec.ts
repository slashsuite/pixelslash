import type { Locator, Page } from "@playwright/test";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { type Provision, expect, expectHydrated, open, test } from "./fixtures";
import { SHA_MAIN, SHA_WORK, uploadBuild } from "./api-upload";
import { png } from "./png";

/**
 * The snapshot page on a phone (390 x 844): the part that stays on screen as the page scrolls (the
 * app header, the review bar and a stuck pane label) takes at most a fifth of the height, and no
 * control is left under it at any scroll position. The same measurement at 640 px, where the bar is
 * the full one, is over the budget: the check is able to fail.
 *
 * The shots are tall (400 x 1600) with a thin change, so a pane label is stuck one screen down.
 */

const HEIGHT = 844;
const BUDGET = HEIGHT * 0.2;
const TALL = ["page-1", "page-2", "page-3"];
const MAIN = TALL.map((name) => ({ name, png: png(400, 1600) }));
const WORK = TALL.map((name) => ({
  name,
  png: png(400, 1600, [{ x: 0, y: 800, w: 400, h: 6, rgb: [220, 30, 30] }]),
}));

test.use({ viewport: { width: 390, height: HEIGHT } });

/** A branch build whose shots all changed against main, and its second shot's page opened. */
async function openChangedShot(page: Page, provision: Provision) {
  const { token, projectId } = await provision({ org: "Phone Co", project: "phone" });
  await uploadBuild(token, { branch: "main", commitSha: SHA_MAIN }, MAIN);
  const buildId = await uploadBuild(
    token,
    { branch: "work", mergeBaseSha: SHA_MAIN, commitSha: SHA_WORK, ancestorShas: [SHA_MAIN] },
    WORK,
  );
  await open(page, `/projects/${projectId}/builds/${buildId}`);
  await page.getByRole("link", { name: "Review next" }).click();
  await expect(page).toHaveURL(/\/snapshots\//);
  await expectHydrated(page);
  // The middle one, so previous and next are both live.
  await page.getByRole("button", { name: "Next shot" }).click();
  await expect(page.getByText("change 2 of 3").filter({ visible: true })).toBeVisible();
}

/** Where the app header, the review bar and each pane label sit in the viewport. */
const tops = (page: Page) =>
  page.evaluate(() => {
    const bar = document.querySelector("[data-testid=viewer-bar]")?.parentElement;
    const all = [
      document.querySelector("header"),
      bar,
      ...document.querySelectorAll("[data-testid=pane-label]"),
    ];
    return all.map((el) => {
      const rect = el?.getBoundingClientRect();
      return rect && rect.height > 0 ? { top: rect.top, bottom: rect.bottom } : null;
    });
  });

/**
 * The bottom edge of the lowest element stuck to the top (the app header, the bar, a pane label):
 * one that stays where it is when the page scrolls a few more pixels.
 */
async function stuckBottom(page: Page) {
  const y = await page.evaluate(() => window.scrollY);
  const before = await tops(page);
  await page.evaluate((to) => window.scrollTo(0, to), y + 8);
  const after = await tops(page);
  await page.evaluate((to) => window.scrollTo(0, to), y);
  let bottom = 0;
  before.forEach((rect, i) => {
    const moved = after[i];
    if (rect && moved && rect.bottom > 0 && Math.abs(rect.top - moved.top) < 1) {
      bottom = Math.max(bottom, rect.bottom);
    }
  });
  return Math.round(bottom);
}

/** Scrolled one screen down, how much of the top stays covered. */
async function stuckHeightOneScreenDown(page: Page) {
  await page.evaluate((y) => window.scrollTo(0, y), HEIGHT);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(HEIGHT);
  return stuckBottom(page);
}

/** Whether what the page draws at the control's centre is the control (or inside it). */
const onTop = (control: Locator) =>
  control.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return hit !== null && (el === hit || el.contains(hit));
  });

async function noControlCovered(page: Page) {
  const bottom = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
  // The toggles are each checked by their selected radio; the bar's buttons are listed too, so a
  // bar that stops sticking (or a page that scrolls them under the header) fails here as well.
  const controls: [string, Locator][] = [
    [
      "View mode",
      page.getByRole("radiogroup", { name: "View mode" }).getByRole("radio", { checked: true }),
    ],
    [
      "Scale",
      page.getByRole("radiogroup", { name: "Scale" }).getByRole("radio", { checked: true }),
    ],
    ["Accept", page.getByRole("button", { name: /^Accept/ })],
    ["Reject", page.getByRole("button", { name: /^Reject/ })],
    ["Previous shot", page.getByRole("button", { name: "Previous shot" })],
    ["Next shot", page.getByRole("button", { name: "Next shot" })],
  ];
  await inOrder([0, HEIGHT / 2, HEIGHT, bottom], async (y) => {
    await inOrder(controls, async ([name, control]) => {
      await page.evaluate((to) => window.scrollTo(0, to), y);
      await control.focus();
      expect(await onTop(control), `${name}, focused from scroll ${y}`).toBe(true);
      return true;
    });
    return true;
  });
  // A pane label takes no focus: scrolled until it is stuck, it is what shows at its centre.
  const label = page.getByTestId("pane-label").first();
  await page.evaluate((y) => window.scrollTo(0, y), HEIGHT);
  expect(await onTop(label), "a stuck pane label").toBe(true);
}

/**
 * The app header grows after the page has loaded (as a wrapped line or a late font makes it), with
 * the bar's own size unchanged: a control focused from the bottom of the page is scrolled fully
 * below what sticks at the top, so the page's scroll padding followed the header, not its first
 * height.
 */
async function headerGrows(page: Page) {
  const grown = await page.evaluate(() => {
    const header = document.querySelector("header");
    if (!header) throw new Error("no app header");
    const before = header.getBoundingClientRect().height;
    header.style.paddingBottom = "160px";
    return { before, after: header.getBoundingClientRect().height };
  });
  expect(grown.after, JSON.stringify(grown)).toBeGreaterThan(grown.before + 150);
  // At 1:1 the tall shots make the page long enough to scroll a control out of view above.
  await page.getByRole("radiogroup", { name: "Scale" }).getByRole("radio", { name: "1:1" }).click();
  const controls = ["View mode", "Scale"].map((name) =>
    page.getByRole("radiogroup", { name }).getByRole("radio", { checked: true }),
  );
  await inOrder(controls, async (control) => {
    // Brought to the top of the view, as a link to it does: it stops at the scroll padding. (Focus
    // centres a control, so it would clear even a padding measured once.)
    await control.evaluate((el) => el.scrollIntoView({ block: "start", behavior: "instant" }));
    const stuck = await stuckBottom(page);
    const box = await control.evaluate((el) => {
      const { top, bottom } = el.getBoundingClientRect();
      return { top, bottom, height: innerHeight };
    });
    const seen = JSON.stringify({ stuck, box });
    expect(box.top, `below what sticks: ${seen}`).toBeGreaterThanOrEqual(stuck - 0.5);
    expect(box.bottom, `on screen: ${seen}`).toBeLessThanOrEqual(box.height);
    return true;
  });
}

/**
 * Each line of the breadcrumb as it is drawn: the text of every element in the trail with no element
 * inside it, grouped by the top of its box, left to right. A separator is such an element ("/"), so
 * a line that starts with one shows here as a line whose first word is "/".
 */
const crumbLines = (page: Page) =>
  page
    .getByRole("navigation", { name: "Breadcrumb" })
    .filter({ visible: true })
    .evaluate((nav) => {
      const words: { top: number; left: number; text: string }[] = [];
      for (const el of Array.from(nav.querySelectorAll("*"))) {
        const text = el.children.length === 0 ? (el.textContent ?? "").trim() : "";
        const rect = el.getBoundingClientRect();
        if (text && rect.width > 0) words.push({ top: rect.top, left: rect.left, text });
      }
      // A line's words share a top to within a few pixels (the mono sha sits a little lower).
      const lineTops: number[] = [];
      for (const word of words) {
        if (!lineTops.some((top) => Math.abs(top - word.top) < 8)) lineTops.push(word.top);
      }
      return lineTops
        .toSorted((a, b) => a - b)
        .map((top) =>
          words
            .filter((word) => Math.abs(top - word.top) < 8)
            .toSorted((a, b) => a.left - b.left)
            .map((word) => word.text),
        );
    });

test("on a phone, no line of a wrapped breadcrumb starts with a separator", async ({
  page,
  provision,
}) => {
  // Names long enough that the trail wraps at 390: the seed's short ones fit on one line.
  const { token, projectId } = await provision({
    org: "Breadcrumb Co",
    project: "a-project-with-a-long-name",
  });
  await uploadBuild(token, { branch: "main", commitSha: SHA_MAIN }, MAIN.slice(0, 1));
  const buildId = await uploadBuild(
    token,
    {
      branch: "feature/a-long-branch-name",
      mergeBaseSha: SHA_MAIN,
      commitSha: SHA_WORK,
      ancestorShas: [SHA_MAIN],
    },
    WORK.slice(0, 1),
  );
  await open(page, `/projects/${projectId}/builds/${buildId}`);
  await page.getByRole("link", { name: "Review next" }).click();
  await expect(page).toHaveURL(/\/snapshots\//);
  await expectHydrated(page);

  // The trail ends at the shot, so the page it reads is the snapshot's.
  await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText("page-1");
  const lines = await crumbLines(page);
  test.info().annotations.push({
    type: "breadcrumb lines at 390",
    description: lines.map((line) => line.join(" ")).join(" | "),
  });
  // The trail does wrap, so the check below has a second line to read.
  expect(lines.length).toBeGreaterThan(1);
  for (const line of lines) expect(line[0], line.join(" ")).not.toBe("/");
});

for (const scheme of ["light", "dark"] as const) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme });

    test(`the sticky part of the snapshot page fits a phone and covers no control (${scheme})`, async ({
      page,
      provision,
    }) => {
      await openChangedShot(page, provision);
      // The theme toggle names the other theme, so its name says which one the page shows.
      await expect(
        page.getByRole("button", {
          name: `Switch to ${scheme === "dark" ? "light" : "dark"} theme`,
        }),
      ).toBeVisible();
      // And the page itself is in that scheme: the kit's dark tokens hang off `html.dark`.
      expect(await page.evaluate(() => document.documentElement.matches(".dark"))).toBe(
        scheme === "dark",
      );

      await test.step("one screen down, the stuck part is at most a fifth of the height", async () => {
        const stuck = await stuckHeightOneScreenDown(page);
        test
          .info()
          .annotations.push({ type: `stuck height at 390 (${scheme})`, description: `${stuck}px` });
        expect(stuck).toBeLessThanOrEqual(BUDGET);
      });

      await test.step("no control is under it, at any scroll", async () => {
        await noControlCovered(page);
      });

      await test.step("the header grows after load: a focused control still clears it", async () => {
        await headerGrows(page);
      });

      await test.step("from sm, where the bar is the full one, the same check fails", async () => {
        await page.setViewportSize({ width: 640, height: HEIGHT });
        await page.reload();
        await expectHydrated(page);
        const stuck = await stuckHeightOneScreenDown(page);
        test
          .info()
          .annotations.push({ type: `stuck height at 640 (${scheme})`, description: `${stuck}px` });
        expect(stuck).toBeGreaterThan(BUDGET);
      });
    });
  });
}
