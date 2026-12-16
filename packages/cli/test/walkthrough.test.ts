import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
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
  return { out, code, stderr: log.stderr };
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
