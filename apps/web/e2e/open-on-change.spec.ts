import { createHash } from "node:crypto";
import type { Page } from "@playwright/test";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { expect, expectHydrated, open, type Provision, test } from "./fixtures";
import { SHA_MAIN, SHA_WORK, type Shot, uploadBuild } from "./api-upload";
import { png } from "./png";
import { regionBoxes } from "./snapshot-viewer";

/**
 * A tall shot whose first change sits below the first screen opens scrolled to it, at Fit, side by
 * side, with the box wholly below the sticky bar and pane label, on a wide screen and a phone. A
 * shot changed at its top, and an unchanged one, open where the page starts. Where the explanation
 * sits on a short shot is compare-view.spec.ts's. A page the reviewer has already moved, or touched
 * before the pictures loaded, stays where they left it.
 */

/**
 * Where the first change box sits against the sticky things above it: the bar (the viewer bar's
 * sticky parent) and the pane label under it, and the window's bottom.
 */
async function firstChangeOf(page: Page) {
  return page.evaluate(() => {
    const boxes = [
      ...document.querySelectorAll(
        'section[aria-label="Snapshot viewer"] rect[data-kind="change"]',
      ),
    ];
    if (boxes.length === 0) throw new Error("no change box on the page");
    const first = boxes
      .map((b) => ({ b, rect: b.getBoundingClientRect() }))
      .reduce((a, b) => (b.rect.top < a.rect.top ? b : a));
    const box = first.rect;
    const bar = document.querySelector('[data-testid="viewer-bar"]')?.parentElement;
    // The label of the pane that holds the box: on a phone the panes stack, each with its own.
    const label = first.b.closest("figure")?.querySelector('[data-testid="pane-label"]');
    if (!bar || !label) throw new Error("no bar or pane label on the page");
    return {
      top: box.top,
      bottom: box.bottom,
      barBottom: bar.getBoundingClientRect().bottom,
      labelBottom: label.getBoundingClientRect().bottom,
      innerHeight: window.innerHeight,
      scrollY: window.scrollY,
    };
  });
}

/** Two frames after the viewer settled, so a scroll the page was going to make has been made. */
const settled = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done(window.scrollY))),
      ),
  );

const plain = png(400, 1600);
const deep = png(400, 1600, [{ x: 100, y: 850, w: 200, h: 60, rgb: [220, 30, 30] }]);
const omega = png(400, 1600, [{ x: 100, y: 1100, w: 200, h: 60, rgb: [30, 30, 220] }]);

async function tallBuild(provision: Provision, shots: Shot[]) {
  const { token, projectId } = await provision({ org: "Scroll Co", project: "scroll" });
  await uploadBuild(
    token,
    { branch: "main", commitSha: SHA_MAIN },
    shots.map(({ name }) => ({ name, png: plain })),
  );
  const buildId = await uploadBuild(
    token,
    { branch: "work", commitSha: SHA_WORK, mergeBaseSha: SHA_MAIN, ancestorShas: [SHA_MAIN] },
    shots,
  );
  return `/projects/${projectId}/builds/${buildId}`;
}

const twoTallShots = (provision: Provision) =>
  tallBuild(provision, [
    { name: "alpha", png: deep },
    { name: "omega", png: omega },
  ]);

const picture = (page: Page, name: string) => page.getByRole("img", { name, exact: true });

test("a tall shot opens scrolled to its first change, below the bar; a shot changed at its top or unchanged stays put", async ({
  page,
  provision,
}) => {
  const build = await tallBuild(provision, [
    { name: "deep", png: deep },
    { name: "summit", png: png(400, 1600, [{ x: 0, y: 0, w: 8, h: 8, rgb: [220, 30, 30] }]) },
    { name: "steady", png: plain },
  ]);
  const follow = async (name: string) => {
    await page
      .getByRole("link", { name: new RegExp(name, "i") })
      .first()
      .click();
    await expect(page).toHaveURL(/\/snapshots\//);
    await expectHydrated(page);
  };
  const shot = async (name: string) => {
    await open(page, build);
    await follow(name);
  };
  const unchangedShot = async (name: string) => {
    await open(page, `${build}?tab=unchanged`);
    await page.getByRole("button", { name: /unchanged shots? (is|are) folded away/ }).click();
    await follow(name);
  };

  await inOrder(
    [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ],
    async (size) => {
      await page.setViewportSize(size);
      await test.step(`${size.width}: the deep change is scrolled to, wholly below the bar and the pane label`, async () => {
        await shot("deep");
        await expect(regionBoxes(page).first()).toBeVisible();
        await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
        await settled(page);
        const first = await firstChangeOf(page);
        const at = JSON.stringify(first);
        expect(first.labelBottom, at).toBeGreaterThanOrEqual(first.barBottom - 1);
        expect(first.top, at).toBeGreaterThanOrEqual(first.labelBottom);
        expect(first.bottom, at).toBeLessThanOrEqual(first.innerHeight);
      });
      await test.step(`${size.width}: at 1:1, walking back to the deep shot leaves the page where it opens`, async () => {
        await page.getByRole("radio", { name: "1:1" }).click();
        const deepUrl = page.url();
        await page.getByRole("button", { name: "Next shot" }).click();
        await expect(page).not.toHaveURL(deepUrl);
        await expect(regionBoxes(page).first()).toBeVisible();
        await page.getByRole("button", { name: "Previous shot" }).click();
        await expect(page).toHaveURL(deepUrl);
        await expect(page.getByRole("radio", { name: "1:1" })).toBeChecked();
        await expect(regionBoxes(page).first()).toBeVisible();
        expect(await settled(page)).toBe(0);
      });
      await test.step(`${size.width}: a change at the shot's top opens where the page starts`, async () => {
        await shot("summit");
        await expect(regionBoxes(page).first()).toBeVisible();
        expect(await settled(page)).toBe(0);
      });
      await test.step(`${size.width}: an unchanged shot opens where the page starts`, async () => {
        await unchangedShot("steady");
        await picturesLoaded(page);
        expect(await settled(page)).toBe(0);
      });
      return true;
    },
  );
});

/** Every picture in the viewer loaded: a scroll the page was going to make would follow that. */
const picturesLoaded = (page: Page) =>
  expect
    .poll(() =>
      page.evaluate(() => {
        const images = [
          ...document.querySelectorAll<HTMLImageElement>(
            'section[aria-label="Snapshot viewer"] img',
          ),
        ];
        return images.length > 0 && images.every((img) => img.complete && img.naturalWidth > 0);
      }),
    )
    .toBe(true);

/** Holds every request of one resource type until the returned function lets them through. */
async function hold(page: Page, type: "image" | "script", pattern = "**/*") {
  const gate = Promise.withResolvers<void>();
  await page.route(pattern, async (route) => {
    await (route.request().resourceType() === type ? gate.promise : undefined);
    await route.continue();
  });
  return async () => {
    gate.resolve();
    await page.unrouteAll({ behavior: "wait" });
  };
}

test("a page the reviewer has moved or touched is never jumped to the change; a click or a j/k walk still opens on it", async ({
  page,
  provision,
}) => {
  const build = await twoTallShots(provision);
  // Short enough that the build page scrolls too.
  await page.setViewportSize({ width: 1280, height: 480 });
  // The URL changes before the shot does, so each step waits for the shot it is about.
  const shown = (name: string) => expect(picture(page, `${name} on the branch`)).toBeVisible();
  const onTheChange = async (name: string) => {
    await shown(name);
    await expect(regionBoxes(page).first()).toBeVisible();
    await picturesLoaded(page);
    await expect
      .poll(async () => {
        const first = await firstChangeOf(page);
        return first.top >= first.labelBottom && first.bottom <= first.innerHeight;
      })
      .toBe(true);
  };
  const stayedAt = async (y: number) => {
    await expectHydrated(page);
    await shown("alpha");
    await expect(regionBoxes(page).first()).toBeVisible();
    await picturesLoaded(page);
    expect(await settled(page)).toBe(y);
  };
  const scrollTo = async (y: number) => {
    await page.evaluate((top) => window.scrollTo(0, top), y);
    expect(await settled(page)).toBe(y);
  };

  await test.step("a click from a scrolled build page opens on the change", async () => {
    await open(page, build);
    await scrollTo(60);
    await page.getByRole("link", { name: /alpha/i }).first().press("Enter");
    await expect(page).toHaveURL(/\/snapshots\//);
    await onTheChange("alpha");
  });
  const first = page.url();
  const refresh = Promise.withResolvers<void>();
  await test.step("a j/k walk at Fit opens each shot on its change", async () => {
    await page.keyboard.press("j");
    await onTheChange("omega");
    // Going back shows cached alpha while its loader refreshes both picture URLs.
    await page.route(
      /_serverFn.*snapshotId/,
      async (route) => {
        await refresh.promise;
        await route.continue();
      },
      { times: 1 },
    );
    await page.keyboard.press("k");
    await onTheChange("alpha");
  });
  await test.step("a reload of a scrolled page stays where it was", async () => {
    await scrollTo(60);
    // Restore runs while the viewer is still too short to scroll.
    const release = await hold(page, "image");
    // Keep the outgoing replacements pending too. On unload the old pictures can
    // disappear before the router saves the scroll position.
    refresh.resolve();
    await expect(picture(page, "alpha on main")).toHaveJSProperty("complete", false);
    await expect(picture(page, "alpha on the branch")).toHaveJSProperty("complete", false);
    expect(await settled(page)).toBe(60);
    await page.reload({ waitUntil: "commit" });
    await expectHydrated(page);
    await release();
    await stayedAt(60);
  });
  await test.step("focusing a control in the sticky bar leaves the page where it is", async () => {
    await page.getByRole("button", { name: "Next shot" }).focus();
    expect(await settled(page)).toBe(60);
  });
  await test.step("a back navigation returns to where the reviewer was", async () => {
    await page.getByRole("button", { name: "Next shot" }).press("Enter");
    await onTheChange("omega");
    await page.goBack();
    await stayedAt(60);
  });
  await test.step("a key pressed before the pictures load leaves the page where it opened", async () => {
    const release = await hold(page, "image");
    await page.goto(first, { waitUntil: "commit" });
    await expectHydrated(page);
    await page.keyboard.press("Shift");
    await release();
    await stayedAt(0);
  });
  await test.step("a scroll made before the page hydrates is not jumped to the change", async () => {
    const release = await hold(page, "script");
    await page.goto(first, { waitUntil: "commit" });
    await expect(page.getByRole("button", { name: "Next shot" })).toBeVisible();
    // The server can stream the toolbar before the pictures give the page room to scroll.
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight))
      .toBeGreaterThanOrEqual(60);
    await scrollTo(60);
    await release();
    await stayedAt(60);
  });
});

async function keepModeInView(page: Page, release: () => Promise<void>) {
  const mode = page
    .getByRole("radiogroup", { name: "View mode" })
    .getByRole("radio", { checked: true });
  await mode.focus();
  await expect(mode).toBeFocused();
  await expect(mode).toBeInViewport({ ratio: 1 });
  expect(await settled(page)).toBe(0);
  await release();
  await expectHydrated(page);
  await picturesLoaded(page);
  expect(await settled(page)).toBe(0);
  await expect(mode).toBeFocused();
  await expect(mode).toBeInViewport({ ratio: 1 });
}

test("View mode can receive focus before the page hydrates", async ({ page, provision }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const build = await twoTallShots(provision);
  await open(page, build);
  const first = await page
    .getByRole("link", { name: "Review next" })
    .evaluate((link: HTMLAnchorElement) => link.href);
  const release = await hold(page, "script");
  await page.goto(first, { waitUntil: "commit" });
  await keepModeInView(page, release);
});

for (const scheme of ["light", "dark"] as const) {
  test.describe(`phone in ${scheme} mode`, () => {
    test.use({ colorScheme: scheme, viewport: { width: 390, height: 844 } });

    test("a late second picture keeps the focused View mode on screen", async ({
      page,
      provision,
    }) => {
      const build = await twoTallShots(provision);
      await open(page, build);
      // The second branch picture has its own content hash. Hold it even if Next prefetches it.
      const hash = createHash("sha256").update(omega).digest("hex");
      const release = await hold(page, "image", `**/${hash}.png*`);
      await page.getByRole("link", { name: "Review next" }).click();
      await expectHydrated(page);
      await expect(picture(page, "alpha on the branch")).toBeVisible();
      await picturesLoaded(page);
      await page.getByRole("button", { name: "Next shot" }).click();
      const branch = picture(page, "omega on the branch");
      await expect(branch).toBeAttached();
      await expect(picture(page, "omega on main")).toHaveJSProperty("complete", true);
      await expect(branch).toHaveJSProperty("complete", false);
      await keepModeInView(page, release);
    });
  });
}
