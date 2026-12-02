import type { Page } from "@playwright/test";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { expect, open, test } from "./fixtures";
import { CHANGED, SHA_MAIN, SHA_WORK, WHITE, uploadBuild } from "./api-upload";
import { openRunCard } from "./build-workspace";
import { sql } from "./d1";
import { type Measured, describe, measureText, underFloor } from "./type-floor";

/**
 * No text in the review app is drawn under 14px, the kit's smallest step: a computed size, so only
 * a browser can measure it, on the two pages a reviewer scans most (the builds list and a build),
 * with their folded parts opened, in light and in dark. A kit bump that brings back a smaller step
 * fails here. How the pages look is the visual job's; this measures one number.
 */

const SHOTS = [
  { name: "hero", png: WHITE },
  { name: "ticker", png: WHITE },
  { name: "footer", png: WHITE },
];

/** The named meta must be among what was measured, so the floor never passes on nothing. */
function expectMeasured(all: Measured[], what: string, match: (m: Measured) => boolean) {
  expect(all.some(match), `${what} was measured`).toBe(true);
}

async function expectFloor(page: Page, where: string) {
  const all = await measureText(page);
  const under = underFloor(all);
  expect(under, `text under 14px on ${where}:\n${describe(under)}`).toEqual([]);
  return all;
}

/** The system's theme, with no cookie, picks the page's; the toggle then names the other one. */
async function expectTheme(page: Page, theme: "light" | "dark") {
  const other = theme === "dark" ? "light" : "dark";
  await expect(
    page.getByRole("button", { name: /^Switch to (dark|light) theme$/ }),
    `the page is ${theme}`,
  ).toHaveAccessibleName(`Switch to ${other} theme`);
}

test("no text on the builds list or a build page is drawn under 14px", async ({
  page,
  provision,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { projectId, token } = await provision({ org: "Type Co", project: "type" });
  await uploadBuild(token, { branch: "main", commitSha: SHA_MAIN }, SHOTS);
  const buildId = await uploadBuild(
    token,
    {
      branch: "feature/type",
      commitSha: SHA_WORK,
      mergeBaseSha: SHA_MAIN,
      ancestorShas: [SHA_MAIN],
      prNumber: 7,
    },
    [{ name: "hero", png: CHANGED }, ...SHOTS.slice(1)],
  );
  // Three more quiet main builds, so the list folds two of them.
  await inOrder(["c", "d", "e"], async (sha) => {
    await uploadBuild(token, { branch: "main", commitSha: sha.repeat(40) }, SHOTS);
    return true;
  });
  const sentences = [1, 2, 3, 4].map((n) => ({ text: `Sentence ${n}.`, shots: [] }));
  const summary = { model: "e2e-model", at: Date.now(), sentences };
  sql(`UPDATE builds SET ai_summary = '${JSON.stringify(summary)}' WHERE id = '${buildId}'`);
  const list = `/projects/${projectId}`;
  const build = `${list}/builds/${buildId}`;

  await test.step("the row's height and how many rows the first screen holds", async () => {
    await open(page, list);
    const rows = page.getByTestId("build-row");
    await expect(rows.first()).toBeVisible();
    const { heights, fit, room } = await rows.evaluateAll((all) => {
      const boxes = all.map((row) => row.getBoundingClientRect());
      return {
        heights: boxes.map((box) => Math.round(box.height)),
        fit: boxes.filter((box) => box.top >= 0 && box.bottom <= window.innerHeight).length,
        // How many rows of this height the first screen could hold below the first row's top.
        room: Math.floor((window.innerHeight - (boxes[0]?.top ?? 0)) / (boxes[0]?.height ?? 1)),
      };
    });
    test.info().annotations.push({
      type: "density",
      description: `build-row heights ${heights.join(", ")} px; ${fit} of ${heights.length} rows fully in 1440x900, room for ${room}`,
    });
  });

  await inOrder(["light", "dark"] as const, async (theme) => {
    await page.emulateMedia({ colorScheme: theme });
    await test.step(`the builds list, its fold opened, ${theme}`, async () => {
      await open(page, list);
      await expectTheme(page, theme);
      await page.getByTestId("build-fold").getByRole("button").click();
      await expect(page.getByTestId("build-row")).toHaveCount(5);
      const all = await expectFloor(page, `the builds list (${theme})`);
      expectMeasured(all, "the sha caption", (m) => m.text === "bbbbbbb");
      expectMeasured(all, "the PR caption", (m) => m.text.startsWith("PR #"));
      expectMeasured(all, "whole branch", (m) => m.text === "whole branch");
      expectMeasured(all, "build-status", (m) => m.testid === "build-status");
      expectMeasured(all, "the mix legend", (m) => m.testid === "snapshot-mix");
    });

    await test.step(`the build page, Show all and This run opened, ${theme}`, async () => {
      await open(page, build);
      await expectTheme(page, theme);
      await page
        .getByRole("button", { name: /show all/i })
        .first()
        .click();
      await openRunCard(page);
      const all = await expectFloor(page, `the build page (${theme})`);
      expectMeasured(all, "the px in line", (m) => / px in \d+ box/.test(m.text));
      expectMeasured(all, "build-status", (m) => m.testid === "build-status");
    });
    return true;
  });

  await test.step("the walker fails on 13px: a control", async () => {
    await open(page, list);
    await page.addStyleTag({
      content: '[data-testid="build-status"] { font-size: 13px !important; }',
    });
    const under = underFloor(await measureText(page));
    expect(under.length, "the control found something").toBeGreaterThan(0);
    expect(under.filter((m) => m.testid !== "build-status")).toEqual([]);
    await page.evaluate(() => document.head.lastElementChild?.remove());
    expect(underFloor(await measureText(page))).toEqual([]);
  });
});
