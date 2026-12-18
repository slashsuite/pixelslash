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

async function prepare(page: Page, provision: Provision, count = 3, paired = true) {
  const { token, projectId, orgId } = await provision();
  await uploadBuild(
    token,
    { branch: "main", commitSha: SHA_MAIN },
    shots(WHITE).slice(0, paired ? count : 1),
  );
  const build = await uploadBuild(
    token,
    {
      branch: "work",
      commitSha: SHA_WORK,
      mergeBaseSha: SHA_MAIN,
      ancestorShas: [SHA_MAIN],
    },
    shots(CHANGED).slice(0, count),
  );
  await open(page, `/projects/${projectId}/builds/${build}`);
  const href = await page.getByRole("link", { name: "Review next" }).getAttribute("href");
  if (!href) throw new Error("Missing first comparison");
  return { href, orgId };
}

async function walk(page: Page, provision: Provision) {
  const { href, orgId } = await prepare(page, provision);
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

test("Next reuses one loader after both panes decode and starts warming the next pair", async ({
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
    // Dev can run the effect twice. Count distinct panes, not decode calls.
    const decoded = new Set<HTMLImageElement>();
    HTMLImageElement.prototype.decode = async function () {
      await Reflect.apply(decode, this, []);
      decoded.add(this);
      document.documentElement.dataset.decoded = String(decoded.size);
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
  await expect.poll(() => images.length).toBe(before + 2);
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
  const { requests, images } = await walk(page, provision);
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset.checked))
    .toBe("yes");
  expect(await page.evaluate(() => document.documentElement.dataset.decoded)).toBeUndefined();
  expect(requests).toHaveLength(0);
  expect(images).toHaveLength(2);
  await next(page);
  expect(requests).toHaveLength(1);
});

test("hiding the page during the loader prevents image prefetch", async ({ page, provision }) => {
  const { href } = await prepare(page, provision, 2);
  const images: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/images/")) images.push(request.url());
  });
  await page.route(
    /_serverFn.*snapshotId/,
    async (route) => {
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          get() {
            document.documentElement.dataset.visibilityChecked = "yes";
            return "hidden";
          },
        });
      });
      await route.continue();
    },
    { times: 1 },
  );
  const loaded = page.waitForEvent("requestfinished", snapshot);
  await open(page, href);
  await loaded;
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset.visibilityChecked))
    .toBe("yes");
  expect(images).toHaveLength(2);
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

for (const count of [1, 2]) {
  test(`Next decodes ${count} cached destination PNGs without a network trip`, async ({
    page,
    provision,
  }) => {
    const { href } = await prepare(page, provision, 2, count === 2);
    // Routing would disable Chromium's HTTP cache. Observe the signed URLs passively.
    const session = await page.context().newCDPSession(page);
    const requests = new Map<string, string>();
    const cached = new Set<string>();
    const finished = new Set<string>();
    await session.send("Network.enable");
    session.on("Network.requestWillBeSent", ({ requestId, request }) => {
      if (new URL(request.url).pathname.startsWith("/images/"))
        requests.set(requestId, request.url);
    });
    session.on("Network.requestServedFromCache", ({ requestId }) => cached.add(requestId));
    session.on("Network.responseReceived", ({ requestId, response }) => {
      if (response.fromDiskCache) cached.add(requestId);
    });
    session.on("Network.loadingFinished", ({ requestId }) => {
      if (requests.has(requestId)) finished.add(requestId);
    });
    await open(page, href);
    await expect.poll(() => finished.size).toBe(2 + count);
    const before = new Set(requests.values());
    requests.clear();
    await page.getByRole("button", { name: "Next shot" }).click();
    await expect(page.getByTestId("position")).toHaveText("shot 2 of 2");
    const panes = page.getByRole("img", { name: /^second on / });
    await expect(panes).toHaveCount(count);
    const sources = await panes.evaluateAll(async (nodes) =>
      Promise.all(
        nodes.map(async (node) => {
          if (!(node instanceof HTMLImageElement)) throw new Error("Expected a shot image");
          await node.decode();
          return node.currentSrc;
        }),
      ),
    );
    expect(sources.every((src) => before.has(src))).toBe(true);
    expect([...requests.keys()].filter((id) => !cached.has(id))).toEqual([]);
    await session.detach();
  });
}

async function withPendingPair(page: Page, provision: Provision, act: () => Promise<void>) {
  const { href } = await prepare(page, provision, 2);
  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const requests: string[] = [];
  await page.route("**/images/**", async (route) => {
    requests.push(route.request().url());
    if (requests.length > 2) {
      if (requests.length === 4) pending.resolve();
      await release.promise;
    }
    await route.continue();
  });
  try {
    await open(page, href);
    await pending.promise;
    await act();
  } finally {
    release.resolve();
  }
  return requests;
}

test("leaving the page cancels pending image prefetches", async ({ page, provision }) => {
  await withPendingPair(page, provision, async () => {
    const cancelled = new Set<string>();
    page.on("requestfailed", (request) => {
      if (request.url().includes("/images/")) cancelled.add(request.url());
    });
    await page.getByRole("link", { name: "work bbbbbbb" }).click();
    await expect.poll(() => cancelled.size).toBe(2);
  });
});

test("Next joins a pending image download", async ({ page, provision }) => {
  const requests = await withPendingPair(page, provision, async () => {
    await page.getByRole("button", { name: "Next shot" }).click();
    await expect(page.getByTestId("position")).toHaveText("shot 2 of 2");
  });
  const panes = page.getByRole("img", { name: /^second on / });
  await expect(panes).toHaveCount(2);
  await panes.evaluateAll(async (nodes) =>
    Promise.all(
      nodes.map(async (node) => {
        if (node instanceof HTMLImageElement) await node.decode();
      }),
    ),
  );
  expect(requests).toHaveLength(4);
});
