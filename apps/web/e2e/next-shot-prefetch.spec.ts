import type { Page, Request } from "@playwright/test";
import { CHANGED, SHA_MAIN, SHA_WORK, WHITE, uploadBuild } from "./api-upload";
import { sql } from "./d1";
import { expect, open, type Provision, test } from "./fixtures";

function snapshot(request: Request) {
  return (
    request.method() === "GET" &&
    request.url().includes("_serverFn") &&
    request.url().includes("snapshotId")
  );
}

const shots = (png: Buffer) => ["first", "second", "third"].map((name) => ({ name, png }));

async function walk(page: Page, provision: Provision) {
  const { token, projectId, orgId } = await provision();
  await uploadBuild(token, { branch: "main", commitSha: SHA_MAIN }, shots(WHITE));
  const build = await uploadBuild(
    token,
    {
      branch: "work",
      commitSha: SHA_WORK,
      mergeBaseSha: SHA_MAIN,
      ancestorShas: [SHA_MAIN],
    },
    shots(CHANGED),
  );
  await open(page, `/projects/${projectId}/builds/${build}`);
  const href = await page.getByRole("link", { name: "Review next" }).getAttribute("href");
  if (!href) throw new Error("Missing first comparison");
  const requests: Request[] = [];
  const images: Request[] = [];
  page.on("request", (request) => {
    if (snapshot(request)) requests.push(request);
    if (request.url().includes("/images/orgs/")) images.push(request);
  });
  await open(page, href);
  await expect(page.getByTestId("position")).toHaveText("shot 1 of 3");
  return { requests, images, orgId };
}

async function next(page: Page) {
  await page.keyboard.press("j");
  await expect(page.getByTestId("position")).toHaveText("shot 2 of 3");
}

test("Next reuses one loader after both panes decode and leaves images to navigation", async ({
  page,
  provision,
}) => {
  await page.addInitScript(() => {
    const descriptor: TypedPropertyDescriptor<() => Promise<void>> | undefined =
      Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "decode");
    const decode = descriptor?.value;
    if (!decode) throw new Error("Missing image decode");
    const released = new Promise<void>((resolve) =>
      window.addEventListener("release-images", () => resolve()),
    );
    HTMLImageElement.prototype.decode = async function () {
      await Reflect.apply(decode, this, []);
      document.documentElement.dataset.decoded = String(
        Number(document.documentElement.dataset.decoded ?? 0) + 1,
      );
      await released;
    };
  });
  const { requests, images } = await walk(page, provision);
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.decoded)).toBe("2");
  expect(requests).toHaveLength(0);
  const before = images.length;
  const loaded = page.waitForEvent("requestfinished", snapshot);
  await page.evaluate(() => window.dispatchEvent(new Event("release-images")));
  const warmed = await loaded;
  expect(images).toHaveLength(before);
  await page.clock.setFixedTime(new Date(Date.now() + 10_000));
  await next(page);
  const id = new URL(page.url()).pathname.split("/").at(-1);
  expect(warmed.url()).toContain(id);
  expect(requests.filter((r) => r.url() === warmed.url())).toHaveLength(1);
  const revisited = page.waitForEvent(
    "requestfinished",
    (request) => request.url() === warmed.url(),
  );
  await page.goBack();
  await expect(page.getByTestId("position")).toHaveText("shot 1 of 3");
  await page.goForward();
  await revisited;
  await expect(page.getByTestId("position")).toHaveText("shot 2 of 3");
  expect(requests.filter((r) => r.url() === warmed.url())).toHaveLength(2);
});

test("Save-Data leaves the next comparison cold", async ({ page, provision }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "connection", {
      value: {
        get saveData() {
          document.documentElement.dataset.checked = "yes";
          return true;
        },
      },
    });
    HTMLImageElement.prototype.decode = () => {
      document.documentElement.dataset.decoded = "yes";
      return Promise.resolve();
    };
  });
  const { requests } = await walk(page, provision);
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset.checked))
    .toBe("yes");
  expect(await page.evaluate(() => document.documentElement.dataset.decoded)).toBeUndefined();
  expect(requests).toHaveLength(0);
  await next(page);
  expect(requests).toHaveLength(1);
});

test("expired preloads recheck membership before showing the next shot", async ({
  page,
  provision,
}) => {
  const loaded = page.waitForEvent("requestfinished", snapshot);
  const { requests, orgId } = await walk(page, provision);
  const warmed = await loaded;
  sql(`DELETE FROM members WHERE org_id = '${orgId}'`);
  await page.clock.setFixedTime(new Date(Date.now() + 16_000));
  await page.evaluate(() => {
    new MutationObserver(() => {
      if (document.body.innerText.includes("shot 2 of 3"))
        document.documentElement.dataset.stale = "yes";
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  await page.keyboard.press("j");
  await expect(page.getByText("Page not found")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.dataset.stale)).toBeUndefined();
  expect(requests.filter((r) => r.url() === warmed.url())).toHaveLength(2);
});

test("accept invalidates the next comparison before moving on", async ({ page, provision }) => {
  const loaded = page.waitForEvent("requestfinished", snapshot);
  const { requests } = await walk(page, provision);
  const warmed = await loaded;
  await page.keyboard.press("a");
  await expect(page.getByTestId("position")).toHaveText("shot 2 of 3");
  expect(requests.filter((r) => r.url() === warmed.url())).toHaveLength(2);
});

test("a failed preload leaves the current shot usable and Next retries", async ({
  page,
  provision,
}) => {
  await page.route(/_serverFn.*snapshotId/, (route) => route.abort(), { times: 1 });
  const failed = page.waitForEvent("requestfailed", snapshot);
  const { requests } = await walk(page, provision);
  const missed = await failed;
  await expect(page.getByTestId("position")).toHaveText("shot 1 of 3");
  await next(page);
  expect(requests.filter((r) => r.url() === missed.url())).toHaveLength(2);
});
