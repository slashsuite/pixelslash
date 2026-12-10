import { expect, expectHydrated, open, test } from "./fixtures";
import { SHA_MAIN, SHA_WORK, uploadBuild } from "./api-upload";
import { png } from "./png";

/**
 * A shot page whose script never loads (a stale asset after a deploy, a blocked chunk) still says
 * why Accept does nothing: the server HTML shows the loading text, and CSS alone swaps it for
 * "reload it" after 8 s, since no script runs to change it.
 */

const LOADING = "Loading the page; Reject and Accept work once it is ready.";
const STALLED = "The page did not finish loading; reload it.";

test("a page that never hydrates says so in the review bar", async ({ page, provision }) => {
  const { token, projectId } = await provision({ org: "Stall Co", project: "stall" });
  await uploadBuild(token, { branch: "main", commitSha: SHA_MAIN }, [
    { name: "home", png: png(64, 48) },
  ]);
  const buildId = await uploadBuild(
    token,
    { branch: "work", mergeBaseSha: SHA_MAIN, commitSha: SHA_WORK, ancestorShas: [SHA_MAIN] },
    [{ name: "home", png: png(64, 48, [{ x: 8, y: 8, w: 16, h: 12, rgb: [220, 30, 30] }]) }],
  );
  await open(page, `/projects/${projectId}/builds/${buildId}`);
  await page.getByRole("link", { name: "Review next" }).click();
  await expect(page).toHaveURL(/\/snapshots\//);
  await expectHydrated(page);
  const url = page.url();

  // Every script the page asks for fails, so React never hydrates.
  await page.route(/\.(m?js|tsx?)(\?.*)?$/, (route) => route.abort());
  await page.goto(url);
  const bar = page.getByTestId("viewer-bar");
  await expect(bar.getByText(LOADING)).toBeVisible();
  await expect(bar.getByRole("button", { name: /^Accept/ })).toBeDisabled();
  await expect(bar.getByText(STALLED)).toBeVisible({ timeout: 15_000 });
  await expect(bar.getByText(LOADING)).toBeHidden();
});
