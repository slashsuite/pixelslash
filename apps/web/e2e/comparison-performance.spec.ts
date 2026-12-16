import { cpus } from "node:os";
import type { Page, Request } from "@playwright/test";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { SHA_MAIN, SHA_WORK, uploadBuild } from "./api-upload";
import { checkBudget, summarize, type Journey } from "./comparison-budget";
import { expect, open, test } from "./fixtures";
import { png } from "./png";
import { SERVER } from "./ports";
import { SIGNED_IN } from "./session";

// From apps/web on a reserved machine:
// PIXELSLASH_COMPARISON_BUDGET=1 bunx playwright test comparison-performance
// Substitute "slow" for "1" to exercise the runner's failure exit without timing a browser.
const mode = process.env["PIXELSLASH_COMPARISON_BUDGET"];
const names = ["alpha", "bravo"];
const shots = (branch: boolean) =>
  names.map((name, index) => ({
    name,
    viewport: "1280x720",
    png: png(
      1280,
      720,
      [{ x: 0, y: 0, w: 200, h: 100, rgb: [branch ? 220 : 30, index * 100, 60] }],
      index,
    ),
  }));

// Run from document creation so Playwright's own navigation and assertion waits never
// enter the timings. Keep the activation timestamp across full document navigations.
function observeViewer() {
  const win = window;
  win.comparisonSamples = {};
  const now = () => win.performance.timeOrigin + win.performance.now();
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Enter" || event.key === "j")
        sessionStorage.setItem("activation", String(now()));
    },
    true,
  );
  const visible = (element: HTMLElement) => {
    const box = element.getBoundingClientRect();
    return (
      element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      box.width > 0 &&
      box.height > 0 &&
      box.bottom > 0 &&
      box.right > 0 &&
      box.top < win.innerHeight &&
      box.left < win.innerWidth
    );
  };
  const recorded = new Set<string>();
  async function frame() {
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>("button:enabled"));
    if (
      !["Highlight", "Side panel"].every((label) =>
        buttons.some(
          (button) =>
            button.textContent?.includes(label) &&
            visible(button) &&
            !button.closest('[aria-disabled="true"],[inert]'),
        ),
      )
    )
      return;
    const name = Array.from(document.images).some((img) => img.alt === "bravo on main")
      ? "bravo"
      : "alpha";
    if (recorded.has(name)) return;
    const images = ["on main", "on the branch"].map((side) =>
      Array.from(document.images).find((img) => img.alt === name + " " + side),
    );
    const [main, branch] = images;
    if (
      !main ||
      !branch ||
      !images.every(
        (img) =>
          img &&
          img.complete &&
          img.naturalWidth === 1280 &&
          img.naturalHeight === 720 &&
          visible(img),
      )
    )
      return;
    const urls = [main.currentSrc, branch.currentSrc];
    try {
      await Promise.all([main.decode(), branch.decode()]);
    } catch {
      return;
    }
    if (!images.every((img, i) => img && img.currentSrc === urls[i] && visible(img))) return;
    const end = now();
    const start = Number(sessionStorage.getItem("activation")) || performance.timeOrigin;
    const canvas = document.createElement("canvas").getContext("2d")!;
    const colors = [main, branch].map((img) => {
      canvas.drawImage(img, 0, 0, 1, 1, 0, 0, 1, 1);
      return Array.from(canvas.getImageData(0, 0, 1, 1).data);
    });
    win.comparisonSamples[name] = {
      start,
      priorResources: performance
        .getEntriesByType("resource")
        .filter((entry) => performance.timeOrigin + entry.startTime < start)
        .map((entry) => new URL(entry.name).pathname),
      ms: end - start,
      colors,
      paths: urls.map((url) => new URL(url).pathname),
    };
    recorded.add(name);
  }
  function tick() {
    if (!document.querySelector('[data-hydrated="true"]')) {
      requestAnimationFrame(tick);
      return;
    }
    void frame().finally(() => requestAnimationFrame(tick));
  }
  requestAnimationFrame(tick);
}

type Sample = {
  start: number;
  priorResources: string[];
  ms: number;
  colors: number[][];
  paths: string[];
};

declare global {
  interface Window {
    comparisonSamples: Record<string, Sample>;
  }
}

async function read(page: Page, index: number, requests: Request[]) {
  const name = names[index]!;
  await expect(page.getByRole("img", { name: name + " on the branch" })).toBeInViewport({
    timeout: 30_000,
  });
  const result = () => page.evaluate((key) => window.comparisonSamples[key], name);
  await expect.poll(result, { timeout: 30_000 }).toBeDefined();
  const sample = (await result())!;
  expect(sample.colors).toEqual([30, 220].map((red) => [red, index * 100, 60, 255]));
  // Request events can arrive after keydown. Compare browser timestamps, then include
  // resource timings for memory-cache loads that emitted no network event.
  const before = requests
    .filter((request) => {
      const time = request.timing().startTime;
      return time > 0 && time < sample.start;
    })
    .map((request) => new URL(request.url()).pathname);
  const prior = new Set([...before, ...sample.priorResources]);
  return {
    ms: sample.ms,
    untimedRequests: requests.filter((request) => request.timing().startTime <= 0).length,
    priorResourceImages: sample.paths.filter((path) => sample.priorResources.includes(path)).length,
    priorImageRequests: before.filter((path) => path.startsWith("/images/")).length,
    prewarmedImages: sample.paths.filter((path) => prior.has(path)).length,
    priorRoutePaths: [...prior].filter(
      (path) => path.includes("/_server") || path.includes("/snapshots/"),
    ).length,
  };
}

const link = (target: Page) => target.getByRole("link", { name: /alpha/i });
const report = (data: object) => process.stdout.write(JSON.stringify(data) + "\n");

if (mode === "slow") {
  test("injected slow next shot exceeds budget", () => {
    const slow = summarize(Array<number>(10).fill(500));
    expect(slow.p75).toBe(500);
    checkBudget("next", slow);
  });
}

if (mode === "1") {
  test.setTimeout(360_000);
  test("direct, build activation and warm keyboard next", async ({ browser, provision, page }) => {
    expect(process.env["PIXELSLASH_E2E_DEV"]).not.toBe("1");
    const { token, projectId } = await provision();
    await uploadBuild(token, { branch: "main", commitSha: SHA_MAIN }, shots(false));
    const id = await uploadBuild(
      token,
      { branch: "work", commitSha: SHA_WORK, mergeBaseSha: SHA_MAIN, ancestorShas: [SHA_MAIN] },
      shots(true),
    );
    const build = `/projects/${projectId}/builds/${id}`;

    await open(page, build);
    const direct = await link(page).getAttribute("href");
    expect(direct).toContain("/snapshots/");
    const samples: Record<Journey, Awaited<ReturnType<typeof read>>[]> = {
      direct: [],
      click: [],
      next: [],
    };
    await inOrder(
      Array.from({ length: 10 }, (_, i) => i),
      async () => {
        await inOrder(["direct", "click"] as const, async (path) => {
          const context = await browser.newContext({
            storageState: SIGNED_IN,
            baseURL: SERVER,
            viewport: { width: 1280, height: 720 },
          });
          try {
            const trial = await context.newPage();
            const requests: Request[] = [];
            trial.on("request", (request) => requests.push(request));
            await trial.addInitScript(observeViewer);
            if (path === "direct") {
              await open(trial, direct!, { hydrated: false });
              samples.direct.push(await read(trial, 0, []));
            } else {
              await open(trial, build);
              await link(trial).focus();
              await trial.keyboard.press("Enter");
              samples.click.push(await read(trial, 0, requests));
              await trial.keyboard.press("j");
              samples.next.push(await read(trial, 1, requests));
            }
          } finally {
            await context.close();
          }
          return true;
        });
        return true;
      },
    );
    report({
      chromium: browser.version(),
      os: process.platform,
      cpu: cpus()[0]?.model,
      cache:
        "Fresh signed-in contexts for direct and click, same context for next. Shared local preview and D1. Prior requests counted by path before keypress.",
      viewport: "1280x720",
    });
    const results = (["direct", "click", "next"] as const).map((path) => {
      const result = summarize(samples[path].map((sample) => sample.ms));
      report({ path, ...result, samples: samples[path] });
      return { path, result };
    });
    for (const { path, result } of results) checkBudget(path, result);
  });
}
