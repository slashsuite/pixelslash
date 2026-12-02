import type { Locator, Page } from "@playwright/test";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { expect, open, test } from "./fixtures";
import { SHA_MAIN, SHA_WORK, uploadBuild } from "./api-upload";
import { openRunCard } from "./build-workspace";
import { png } from "./png";

/**
 * The build page puts the work first (PS-419): the changed shots come before the run's diagnostics,
 * on the first screen, and "This run" is folded until it is opened. The summary's lead (three
 * sentences, eight links) is `components/build-summary-lead.test.tsx`'s, a thumbnail's 16:10 crop
 * is `lib/thumb-crop.test.ts`'s, its three paths and their badge `components/shot-card.test.tsx`'s,
 * and the phone's width is the page loop's (`pages.spec.ts`). Here: the drawn size of each thumbnail.
 */

const NAMES = ["page-01", "page-02", "page-03"];
const MAIN = png(400, 1600);
// A thin, wide change deep in the page: a strip of red on a tall shot.
const BRANCH = png(400, 1600, [{ x: 0, y: 800, w: 400, h: 6, rgb: [220, 30, 30] }]);

test("the changed shots come first, and the run's diagnostics are folded until opened", async ({
  page,
  provision,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { token, projectId } = await provision({ org: "Build Page Co", project: "buildpage" });
  await uploadBuild(
    token,
    { branch: "main", commitSha: SHA_MAIN },
    NAMES.map((name) => ({ name, png: MAIN })),
  );
  const buildId = await uploadBuild(
    token,
    { branch: "work", commitSha: SHA_WORK, mergeBaseSha: SHA_MAIN, ancestorShas: [SHA_MAIN] },
    NAMES.map((name) => ({ name, png: BRANCH })),
  );
  const run = page.getByTestId("run-disclosure").getByRole("button", { name: "This run" });

  await test.step("the first changed shot is on the first screen, above the run", async () => {
    await open(page, `/projects/${projectId}/builds/${buildId}`);
    const first = page.getByRole("link", { name: /Page 01/ });
    await expect(first).toBeInViewport();
    const before = await first.evaluate((row) => {
      const block = document.querySelector('[data-testid="run-disclosure"]');
      if (!block) throw new Error("no run block");
      return (block.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_PRECEDING) !== 0;
    });
    expect(before, "the first changed shot precedes the run block").toBe(true);
  });

  await test.step("This run is folded, and opens on a click", async () => {
    await expect(run).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId("build-timings")).toBeHidden();
    await openRunCard(page);
    await expect(run).toHaveAttribute("aria-expanded", "true");
  });
});

/**
 * Small story shots, as a component library uploads them: each is smaller than a card's
 * thumbnail box at 1440 wide (about 415x259), so a thumbnail that fills its box draws it past 1x.
 * One per path: a crop, a whole-page change (the badge), a new shot, and a wide strip.
 */
const RED: [number, number, number] = [220, 30, 30];
const SMALL = [
  {
    name: "small-crop",
    main: png(240, 120),
    branch: png(240, 120, [{ x: 100, y: 50, w: 20, h: 12, rgb: RED }]),
  },
  {
    name: "small-whole",
    main: png(200, 120),
    branch: png(200, 120, [{ x: 0, y: 0, w: 200, h: 110, rgb: RED }]),
  },
  {
    name: "wide-strip",
    main: png(408, 36),
    branch: png(408, 36, [{ x: 9, y: 8, w: 300, h: 20, rgb: RED }]),
  },
];
const NEW = { name: "small-new", png: png(180, 110, [{ x: 20, y: 20, w: 60, h: 30, rgb: RED }]) };

/** Each thumbnail's drawn size against its source: an img's natural size, a crop's window. */
type Drawn = { kind: "img" | "crop"; w: number; h: number; maxW: number; maxH: number };

for (const deviceScaleFactor of [1, 2]) {
  test.describe(`at deviceScaleFactor ${deviceScaleFactor}`, () => {
    test.use({ deviceScaleFactor, viewport: { width: 1440, height: 900 } });

    test("no card thumbnail is drawn past 1x, cut at its sides or left blank", async ({
      page,
      provision,
    }) => {
      const { token, projectId } = await provision({ org: "Thumb Co", project: "thumbs" });
      await uploadBuild(
        token,
        { branch: "main", commitSha: SHA_MAIN },
        SMALL.map(({ name, main }) => ({ name, png: main })),
      );
      const buildId = await uploadBuild(
        token,
        { branch: "work", commitSha: SHA_WORK, mergeBaseSha: SHA_MAIN, ancestorShas: [SHA_MAIN] },
        [...SMALL.map(({ name, branch }) => ({ name, png: branch })), NEW],
      );
      await open(page, `/projects/${projectId}/builds/${buildId}`);
      const thumbs = page.getByTestId("group-changed").getByTestId("shot-thumb");
      await expect(thumbs).toHaveCount(SMALL.length);
      await expect(page.getByTestId("shot-thumb-badge")).toHaveCount(1);

      const measure = (thumb: Locator) =>
        thumb.evaluate(async (box): Promise<Drawn> => {
          const img = box.querySelector("img");
          if (img) {
            await img.decode();
            const rect = img.getBoundingClientRect();
            return {
              kind: "img",
              w: rect.width,
              h: rect.height,
              maxW: img.naturalWidth,
              maxH: img.naturalHeight,
            };
          }
          const svg = box.querySelector("svg");
          if (!svg) throw new Error("a thumbnail with neither an img nor an svg");
          const rect = svg.getBoundingClientRect();
          const { width, height } = svg.viewBox.baseVal;
          return { kind: "crop", w: rect.width, h: rect.height, maxW: width, maxH: height };
        });

      const drawn: Drawn[] = [];
      await inOrder(await thumbs.all(), async (thumb) => {
        drawn.push(await measure(thumb));
        return true;
      });
      await page.getByTestId("tab-new").click();
      const fresh = page.getByTestId("group-new").getByTestId("shot-thumb");
      await expect(fresh).toHaveCount(1);
      drawn.push(await measure(fresh));

      expect(drawn.map((d) => d.kind).toSorted()).toEqual(["crop", "crop", "img", "img"]);
      for (const d of drawn) {
        expect(d.w, `${d.kind} width against its source ${d.maxW}`).toBeLessThanOrEqual(
          d.maxW + 0.5,
        );
        expect(d.h, `${d.kind} height against its source ${d.maxH}`).toBeLessThanOrEqual(
          d.maxH + 0.5,
        );
      }
      // The whole shot: its drawn box keeps the shot's own ratio, so nothing is cut from a side.
      for (const d of drawn.filter((one) => one.kind === "img")) {
        expect(d.w / d.h).toBeCloseTo(d.maxW / d.maxH, 1);
      }

      await page.getByTestId("tab-changed").click();
      await expect(thumbs).toHaveCount(SMALL.length);
      // The drawn shot alone, not its box: the box's own grey would count as a second colour.
      const drawnShots = thumbs.getByTestId(/^shot-thumb-(image|crop)$/);
      await expect(drawnShots).toHaveCount(SMALL.length);
      await inOrder(await drawnShots.all(), async (shot) => {
        const { colours, red } = await colourCount(page, await shot.screenshot());
        expect(colours, "a changed card's thumbnail is more than one flat colour").toBeGreaterThan(
          1,
        );
        expect(red, "the change the fixture painted red is on the card").toBeGreaterThan(0);
        return true;
      });
    });
  });
}

/**
 * How many colours a screenshot holds, and how many of its pixels are the fixtures' red, decoded in
 * the page (no PNG dependency here).
 */
function colourCount(page: Page, shot: Buffer): Promise<{ colours: number; red: number }> {
  return page.evaluate(async (b64) => {
    const bitmap = await createImageBitmap(
      await (await fetch(`data:image/png;base64,${b64}`)).blob(),
    );
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("no 2d context");
    ctx.drawImage(bitmap, 0, 0);
    const data = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
    const seen = new Set<number>();
    let red = 0;
    for (let i = 0; i < data.length; i += 4) {
      const [r, g, b] = [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0];
      seen.add((r << 16) | (g << 8) | b);
      // The fixtures' 220,30,30, bare or under the tint; not the box's brighter 239,68,68 stroke.
      if (r > 200 && r < 235 && g < 50 && b < 50) red += 1;
    }
    return { colours: seen.size, red };
  }, shot.toString("base64"));
}
