import type { Page } from "@playwright/test";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { expect, expectHydrated, open, test } from "./fixtures";
import { SHA_MAIN, SHA_WORK, uploadBuild } from "./api-upload";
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

test("a tall shot opens scrolled to its first change, below the bar; a shot changed at its top or unchanged stays put", async ({
  page,
  provision,
}) => {
  const { token, projectId } = await provision({ org: "Scroll Co", project: "scroll" });
  const plain = png(400, 1600);
  await uploadBuild(token, { branch: "main", commitSha: SHA_MAIN }, [
    { name: "deep", png: plain },
    { name: "summit", png: plain },
    { name: "steady", png: plain },
  ]);
  const buildId = await uploadBuild(
    token,
    { branch: "work", commitSha: SHA_WORK, mergeBaseSha: SHA_MAIN, ancestorShas: [SHA_MAIN] },
    [
      // The change sits about halfway down a 400x1600 page: below the first screen at Fit.
      {
        name: "deep",
        png: png(400, 1600, [{ x: 100, y: 850, w: 200, h: 60, rgb: [220, 30, 30] }]),
      },
      { name: "summit", png: png(400, 1600, [{ x: 0, y: 0, w: 8, h: 8, rgb: [220, 30, 30] }]) },
      { name: "steady", png: plain },
    ],
  );
  const follow = async (name: string) => {
    await page
      .getByRole("link", { name: new RegExp(name, "i") })
      .first()
      .click();
    await expect(page).toHaveURL(/\/snapshots\//);
    await expectHydrated(page);
  };
  const shot = async (name: string) => {
    await open(page, `/projects/${projectId}/builds/${buildId}`);
    await follow(name);
  };
  const unchangedShot = async (name: string) => {
    await open(page, `/projects/${projectId}/builds/${buildId}?tab=unchanged`);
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
        const deep = page.url();
        await page.getByRole("button", { name: "Next shot" }).click();
        await expect(page).not.toHaveURL(deep);
        await expect(regionBoxes(page).first()).toBeVisible();
        await page.getByRole("button", { name: "Previous shot" }).click();
        await expect(page).toHaveURL(deep);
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
        // Every picture in the viewer loaded: a scroll it was going to make would follow that.
        await expect
          .poll(() =>
            page.evaluate(() =>
              [...document.querySelectorAll('section[aria-label="Snapshot viewer"] img')].every(
                (img) => img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0,
              ),
            ),
          )
          .toBe(true);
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
async function hold(page: Page, type: "image" | "script") {
  const gate = Promise.withResolvers<void>();
  await page.route("**/*", async (route) => {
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
  const { token, projectId } = await provision({ org: "Stay Put Co", project: "stay" });
  const plain = png(400, 1600);
  const alpha = png(400, 1600, [{ x: 100, y: 850, w: 200, h: 60, rgb: [220, 30, 30] }]);
  const omega = png(400, 1600, [{ x: 100, y: 1100, w: 200, h: 60, rgb: [30, 30, 220] }]);
  await uploadBuild(
    token,
    { branch: "main", commitSha: SHA_MAIN },
    ["alpha", "omega"].map((name) => ({ name, png: plain })),
  );
  const buildId = await uploadBuild(
    token,
    { branch: "work", commitSha: SHA_WORK, mergeBaseSha: SHA_MAIN, ancestorShas: [SHA_MAIN] },
    [
      { name: "alpha", png: alpha },
      { name: "omega", png: omega },
    ],
  );
  // Short enough that the build page scrolls too.
  await page.setViewportSize({ width: 1280, height: 480 });
  // The URL changes before the shot does, so each step waits for the shot it is about.
  const shown = (name: string) =>
    expect(page.getByRole("img", { name: `${name} on the branch`, exact: true })).toBeVisible();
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
    await open(page, `/projects/${projectId}/builds/${buildId}`);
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
    await expect(page.getByRole("img", { name: "alpha on main", exact: true })).toHaveJSProperty(
      "complete",
      false,
    );
    await expect(
      page.getByRole("img", { name: "alpha on the branch", exact: true }),
    ).toHaveJSProperty("complete", false);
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
    await scrollTo(60);
    await release();
    await stayedAt(60);
  });
});
