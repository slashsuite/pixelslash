import { copyFile, unlink } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { run } from "../src/run.ts";
import { capture, cleanup, tmp } from "./support.ts";

afterAll(cleanup);
type Player = {
  play(): Promise<void>;
  paused: boolean;
  seeking: boolean;
  readyState: number;
  currentTime: number;
};

const urls = ["--live", "http://main.test", "--local", "http://branch.test"];
async function fixture(body: string) {
  const dir = await tmp();
  const file = join(dir, "script.ts");
  const out = join(dir, "result");
  await Bun.write(
    file,
    `export default async function({page,baseURL,step}){
    const branch = baseURL.includes("branch");
    await page.clock.setFixedTime(new Date("2026-01-01"));
    await page.setContent("<h1>Cart</h1>");
    ${body}
  }`,
  );
  const log = capture();
  const code = await run(["walkthrough", file, ...urls, "--out", out], log.io);
  return { out, code, stdout: log.stdout, stderr: log.stderr };
}

test("walkthrough requires both URLs and preserves existing directories", async () => {
  const dir = await tmp();
  const log = capture();
  expect(await run(["walkthrough", "spec.ts", ...urls.slice(0, 2)], log.io)).toBe(2);
  expect(await run(["walkthrough", "spec.ts", ...urls, "--out", dir], log.io)).toBe(2);
  expect(existsSync(dir)).toBe(true);
});

test.each([
  ['await step(page,"  ")', "nonempty"],
  ['await step(page,"Cart"); await step(page,"Cart")', "Duplicate step"],
  ['await Promise.all([step(page,"Cart"),step(page,"Cart")])', "Duplicate step"],
  ['if(!branch) await step(page,"Cart")', "Branch"],
  ['if(branch) await step(page,"Cart")', "Main"],
  ['throw new Error("fixture failed")', "fixture failed"],
  ["", "No steps"],
])("walkthrough removes partial recordings on %s", async (body, message) => {
  const result = await fixture(body);
  expect(result.stderr).toContain(message);
  expect(result.code).toBe(1);
  expect(existsSync(result.out)).toBe(false);
});

describe("a recorded cart walkthrough", () => {
  let result: Awaited<ReturnType<typeof fixture>>;
  beforeAll(async () => {
    result = await fixture(`
    await step(page,"../<script>&");
    await Bun.sleep(branch ? 240 : 40);
    await page.evaluate(color=>{
      document.body.style.background = color;
      document.querySelector("h1").textContent = "Checkout";
    }, branch ? "pink" : "skyblue");
    await step(page,"Checkout");
  `);
  });

  test("writes a video and two numbered checkpoints per side", async () => {
    expect(result).toMatchObject({ code: 0, stderr: "" });
    for (const side of ["main", "branch"]) {
      const dir = join(result.out, side);
      expect(Bun.file(join(dir, "video.webm")).size).toBeGreaterThan(0);
      expect(existsSync(join(dir, "1.png"))).toBe(true);
      expect(existsSync(join(dir, "2.png"))).toBe(true);
    }
    const manifest = await Bun.file(join(result.out, "branch", "manifest.json")).text();
    expect(manifest).toContain("../<script>&");
    expect(manifest).toContain("Checkout");
  });

  test("a reviewer seeks both recordings by name and sees only Checkout changed", async () => {
    const { out } = result;
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(pathToFileURL(join(out, "report.html")).href);
      expect(await page.getByRole("row", { name: /Cart|script/ }).innerText()).toContain(
        "Unchanged",
      );
      expect(await page.getByRole("row", { name: /Checkout/ }).innerText()).toContain("Changed");
      await page
        .locator("video")
        .evaluateAll(async (videos: Player[]) => Promise.all(videos.map((v) => v.play())));
      const seek = async (name: string) => {
        await page.getByRole("button", { name }).click();
        await expect
          .poll(() =>
            page
              .locator("video")
              .evaluateAll((videos: Player[]) =>
                videos.every((v) => v.paused && !v.seeking && v.readyState >= 2),
              ),
          )
          .toBe(true);
        return page
          .locator("video")
          .evaluateAll((videos: Player[]) => videos.map((v) => v.currentTime));
      };
      const first = await seek("../<script>&");
      const last = await seek("Checkout");
      expect(first).toHaveLength(2);
      expect(last[0]).toBeGreaterThan(first[0] ?? 0);
      expect(last[1]).toBeGreaterThan(first[1] ?? 0);
      expect(last[1]).not.toEqual(last[0]);
    } finally {
      await browser.close();
    }
  });
});

test("portable Cart and Checkout comparison supports keyboard, playback, reload and missing media", async () => {
  const result = await fixture(`
 await page.setContent('<style>body{background:#edf3f4;color:#12343b;font:32px system-ui;margin:0 auto;padding:80px;max-width:820px}main{background:white;border-radius:24px;padding:48px}h1{margin:0}p{border-block:2px solid #d7e4e7;padding:36px 0}b{float:right}button{font:inherit;color:white;background:#096957;padding:18px 32px;border:none;border-radius:12px}</style><main><h1>Cart</h1><p>Canvas tote <b>$24.00</b></p><button>Checkout</button></main>');
 await step(page,"Cart");
 await Bun.sleep(branch?900:300);
 await page.evaluate(branch=>{
   document.querySelector("h1").textContent="Checkout";
   const button=document.querySelector("button");
   button.textContent="Place order";
   if(branch)button.style.background="#6743bd";
 },branch);
 await step(page,"Checkout");
 await Bun.sleep(350);
 `);
  expect(result).toMatchObject({ code: 0, stderr: "" });
  const relative = join(result.out, "report.html");
  const portable = join(await tmp(), "report-standalone.html");
  expect(result.stdout).toContain(pathToFileURL(relative).href);
  expect(result.stdout).toContain(pathToFileURL(join(result.out, "report-standalone.html")).href);
  await copyFile(join(result.out, "report-standalone.html"), portable);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(pathToFileURL(portable).href);
    const view = page.getByRole("radio", { name: "Side by side" });
    expect(await view.isChecked()).toBe(true);
    const labels = ["Before: Main", "After: Branch"];
    expect(
      await Promise.all(labels.map((name) => page.getByText(name, { exact: true }).isVisible())),
    ).toEqual([true, true]);
    const players = labels.map((name) => page.getByLabel(name, { exact: true }));
    const times = () =>
      Promise.all(players.map((player) => player.evaluate((v: Player) => v.currentTime)));
    const paused = () =>
      expect
        .poll(async () =>
          Promise.all(
            players.map((player) =>
              player.evaluate((v: Player) => v.paused && !v.seeking && v.readyState >= 2),
            ),
          ),
        )
        .toEqual([true, true]);
    // One circuit: a radio group, four buttons, five links and five stops per
    // Chromium video. Leave four extra stops for native controls and wraparound.
    const tabLimit = 1 + 4 + 5 + 2 * 5 + 4;
    const activate = async (target: typeof view, key = "Enter") => {
      const path: string[] = [];
      const advance = async (): Promise<void> => {
        await page.keyboard.press("Tab");
        const stop = await target.evaluate(
          (el: {
            matches(selector: string): boolean;
            ownerDocument: {
              activeElement: {
                tagName: string;
                getAttribute(name: string): string | null;
                textContent: string | null;
              } | null;
            };
          }) => {
            if (el.matches(":focus")) return null;
            const active = el.ownerDocument.activeElement;
            if (!active) return "no focus";
            const label =
              active.getAttribute("aria-label") ??
              active.getAttribute("value") ??
              active.textContent?.trim().slice(0, 40);
            return `${active.tagName} ${label ?? ""}`;
          },
        );
        if (stop === null) return;
        path.push(stop);
        if (path.length === tabLimit) {
          throw new Error(`Tab never reached ${target.toString()}: ${path.join(" -> ")}`);
        }
        return advance();
      };
      await advance();
      await page.keyboard.press(key);
    };
    await paused();
    const start = await times();
    await activate(view, "Space");
    const button = (name: string) => page.getByRole("button", { name });
    await activate(button("Play both"));
    await expect
      .poll(async () => (await times()).every((time, i) => time > (start[i] ?? 0)))
      .toBe(true);
    await activate(button("Pause both"), "Space");
    await paused();
    await activate(button("Cart"));
    const status = page.getByRole("paragraph").filter({ hasText: /Step \d of/ });
    expect(await status.innerText()).toContain("Cart. Unchanged.");
    await activate(button("Checkout"), "Space");
    await paused();
    const end = await times();
    expect(end[0]).not.toBe(end[1]);
    expect(await status.innerText()).toBe(
      `Step 2 of 2: Checkout. Changed. Before ${end[0]?.toFixed(1)} s, after ${end[1]?.toFixed(1)} s.`,
    );
    expect(page.url()).toMatch(/#step=2&view=side$/);
    await page.reload();
    await paused();
    expect(await times()).toEqual(end);
    expect(await status.innerText()).toContain("Checkout. Changed.");
    await page.goto(pathToFileURL(portable).href + "#view=side");
    await expect.poll(() => page.url()).toMatch(/#step=2&view=side$/);
    await page.goto(pathToFileURL(portable).href + "#step=1");
    await expect.poll(() => status.innerText()).toContain("Cart. Unchanged.");
    await paused();
    expect(await times()).toEqual(start);
    const links = page.getByRole("link");
    expect(await links.count()).toBeGreaterThanOrEqual(5);
    await inOrder(await links.all(), async (link) => {
      await link.click();
      await page.waitForURL(/^blob:/);
      await page.getByRole("img").waitFor();
      await page.goBack();
      return true;
    });
    await page.setViewportSize({ width: 390, height: 844 });
    const [before, after] = await Promise.all(players.map((player) => player.boundingBox()));
    expect(after?.y).toBeGreaterThanOrEqual((before?.y ?? 0) + (before?.height ?? 0));
    expect(await page.evaluate("document.documentElement.scrollWidth")).toBeLessThanOrEqual(390);
    await page.goto(pathToFileURL(relative).href);
    await unlink(join(result.out, "branch/video.webm"));
    await page.reload();
    await page.getByText(/After: Branch unavailable.*branch\/video.webm/).waitFor();
    await button("Checkout").click();
    expect(await status.innerText()).toContain("Checkout. Changed.");
    expect(await page.getByRole("link", { name: "Branch" }).last().getAttribute("href")).toBe(
      "branch/2.png",
    );
  } finally {
    await browser.close();
  }
}, 30000);
