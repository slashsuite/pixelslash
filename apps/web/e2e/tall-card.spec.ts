import type { Locator } from "@playwright/test";
import { expect, open, test } from "./fixtures";
import { SHA_MAIN, SHA_WORK, uploadBuild } from "./api-upload";
import { png } from "./png";

/** The thumbnail's box and the picture drawn in it, in CSS px. */
function sizesOf(thumb: Locator) {
  return thumb.evaluate((box) => {
    const image = box.querySelector('[data-testid="shot-thumb-image"]');
    if (!image) throw new Error("no picture in the thumbnail");
    const [outer, drawn] = [box.getBoundingClientRect(), image.getBoundingClientRect()];
    return {
      box: { top: outer.top, width: outer.width, height: outer.height },
      drawn: { top: drawn.top, width: drawn.width, height: drawn.height },
    };
  });
}

/**
 * A very tall new shot (1280x8000) is shown by its top on the build card: drawn whole in the 16:10
 * box it was a strip about 40 px wide. Its picture fills the card's width from the box's top, the
 * box cuts it at the bottom, and "Top of a tall shot" sits beside the name.
 */
test("a very tall whole shot shows its top at the card's width", async ({ page, provision }) => {
  const { token, projectId } = await provision({ org: "Tall Co", project: "tall" });
  await uploadBuild(token, { branch: "main", commitSha: SHA_MAIN }, [
    { name: "short", png: png(400, 300) },
  ]);
  const buildId = await uploadBuild(
    token,
    { branch: "work", commitSha: SHA_WORK, mergeBaseSha: SHA_MAIN, ancestorShas: [SHA_MAIN] },
    [
      { name: "short", png: png(400, 300) },
      {
        name: "tall-page",
        png: png(1280, 8000, [{ x: 0, y: 0, w: 1280, h: 200, rgb: [220, 30, 30] }]),
      },
    ],
  );
  const atWidth = (width: number, height: number) =>
    test.step(`at ${width} wide`, async () => {
      await page.setViewportSize({ width, height });
      await open(page, `/projects/${projectId}/builds/${buildId}`);
      const cue = page.getByTestId("shot-thumb-tall");
      await expect(cue).toHaveCount(1);
      const card = page.getByTestId("snapshot-row").filter({ has: cue });
      await expect(card.getByTestId("shot-chips").getByTestId("shot-thumb-tall")).toBeVisible();
      const thumb = card.getByTestId("shot-thumb");
      await expect(thumb).toHaveAttribute("data-crop", "top");
      const image = thumb.getByTestId("shot-thumb-image");
      await expect(image).toHaveJSProperty("complete", true);
      const { box, drawn } = await sizesOf(thumb);
      const sizes = JSON.stringify({ box, drawn });
      expect(Math.abs(drawn.width - box.width), sizes).toBeLessThanOrEqual(1);
      expect(Math.abs(drawn.top - box.top), sizes).toBeLessThanOrEqual(1);
      // Cut at the bottom: the picture runs past the box, which shows only its top.
      expect(drawn.height, sizes).toBeGreaterThan(box.height);
    });
  await atWidth(1440, 900);
  await atWidth(390, 844);
});
