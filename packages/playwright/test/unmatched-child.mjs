// Run by `snapshot.spec.ts` in a child process (PS-241): a worker is one process, and its tally of the
// selectors that matched nothing prints when the process exits, so the spec reads that from stderr.
// argv: the ignore selector, then one page body per shot. PIXELSLASH_SNAPSHOT_DIR is the dir.
// It imports the built bundle, the file the package ships.
import { chromium } from "playwright";
import { snapshot } from "../dist/index.js";

const [selector = "", ...bodies] = process.argv.slice(2);
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  /** @param {number} i */
  const shoot = async (i) => {
    const body = bodies[i];
    if (body === undefined) return;
    await page.setContent(body);
    await snapshot(page, `shot-${i}`, { ignore: [selector] });
    await shoot(i + 1);
  };
  await shoot(0);
} finally {
  await browser.close();
}
