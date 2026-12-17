import { errors, type Page } from "@playwright/test";
import { CHANGED, SHA_MAIN, SHA_WORK, WHITE, uploadBuild } from "./api-upload";
import { expect, expectHydrated, open, test, type Provision } from "./fixtures";
import { SENTRY_INGEST } from "./ports";

const shotChunk = /\/assets\/[^/]+\.snapshots\.[^/]+\.js$/;
async function setup(page: Page, provision: Provision) {
  const { projectId, token } = await provision();
  await uploadBuild(token, { branch: "main", commitSha: SHA_MAIN }, [{ name: "home", png: WHITE }]);
  const build = await uploadBuild(
    token,
    { branch: "work", commitSha: SHA_WORK, mergeBaseSha: SHA_MAIN, ancestorShas: [SHA_MAIN] },
    [{ name: "home", png: CHANGED }],
  );
  const path = `/projects/${projectId}/builds/${build}`;

  const loads: string[] = [];
  page.on("load", () => loads.push(new URL(page.url()).pathname));
  await open(page, path);
  const link = page.getByRole("link", { name: "Review next" });
  const shot = await link.getAttribute("href");
  if (!shot) throw new Error("Missing shot");
  return { path, shot, link, loads };
}

async function events() {
  const body: unknown = await (await fetch(`${SENTRY_INGEST}/envelopes`)).json();
  if (!Array.isArray(body)) throw new Error("Invalid envelopes");
  return body
    .map(String)
    .filter((e) => e.includes('"type":"event"') && e.includes("dynamically imported module"));
}

test("a missing shot chunk reloads the requested comparison without a decision or error", async ({
  page,
  provision,
}) => {
  const { path, shot, link, loads } = await setup(page, provision);
  const before = await events();
  await page.route(shotChunk, (r) => r.fulfill({ status: 404 }), { times: 1 });
  await link.click();
  await expect.poll(() => loads).toEqual([path, shot]);
  await expectHydrated(page);
  await expect(page.getByRole("button", { name: "Accept", exact: true })).toBeEnabled();
  await expect(page.getByTestId("review-state")).toHaveText(/pending|waiting/i);
  expect(await events()).toEqual(before);
});

test("a persistent missing chunk shows Retry and reports once", async ({ page, provision }) => {
  const { path, shot, link, loads } = await setup(page, provision);
  const before = await events();
  await page.route(shotChunk, (r) => r.fulfill({ status: 404 }));
  await link.click();
  await expect(page.getByText("Something went wrong")).toBeVisible();
  await expect.poll(events).toHaveLength(before.length + 1);
  await expect(page.waitForEvent("load", { timeout: 5000 })).rejects.toBeInstanceOf(
    errors.TimeoutError,
  );
  expect(loads).toEqual([path, shot]);
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  expect(await events()).toHaveLength(before.length + 1);
});

test("a missing build chunk waits for a decision before reloading", async ({ page, provision }) => {
  const { path, shot, loads } = await setup(page, provision);
  await open(page, shot);
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let decisions = 0;
  await page.route("**/_serverFn/**", async (route) => {
    if (route.request().method() === "POST" && route.request().postData()?.includes("accepted")) {
      decisions++;
      started.resolve();
      await release.promise;
    }
    await route.continue();
  });
  await page.getByRole("button", { name: "Accept", exact: true }).click();
  await started.promise;
  const chunk = /\/assets\/_projectId\.builds\._buildId-[^/]+\.js$/;
  await page.route(chunk, (r) => r.fulfill({ status: 404 }), { times: 1 });
  const failed = page.evaluate(
    () =>
      new Promise<boolean>((resolve) => {
        window.addEventListener("vite:preloadError", (e) => resolve(e.defaultPrevented), {
          once: true,
        });
      }),
  );
  await page.getByRole("link", { name: /^work / }).click();
  expect(await failed).toBe(true);
  expect(loads).toEqual([path, shot]);
  release.resolve();
  await expect.poll(() => loads).toEqual([path, shot, path]);
  await expectHydrated(page);
  await expect(page.getByTestId("review-state")).toHaveText(/accepted by e2e-octocat/);
  expect(decisions).toBe(1);
});
