import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { enginePlaywright } from "./render-browser";

const SCRIPT = fileURLToPath(new URL("./render-browser.ts", import.meta.url));
const WEB = fileURLToPath(new URL("../..", import.meta.url));
const ROOT = join(WEB, "../..");

let browsers = "";
afterEach(() => {
  if (browsers) rmSync(browsers, { recursive: true, force: true });
  browsers = "";
});

const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));

describe("render-browser.ts", () => {
  test("resolves the Playwright the root catalog pins, not whatever bunx would fetch", () => {
    const dir = enginePlaywright();
    const pinned = json(join(ROOT, "package.json")).catalogs.playwright.playwright;
    expect(json(join(dir, "package.json")).version).toBe(pinned);
  });

  test("check fails, naming the Chromium build the engine needs, when that build is not installed", () => {
    browsers = mkdtempSync(join(tmpdir(), "render-browsers-"));
    const core = dirname(Bun.resolveSync("playwright-core/package.json", enginePlaywright()));
    const shell = json(join(core, "browsers.json")).browsers.find(
      (b: { name: string }) => b.name === "chromium-headless-shell",
    );
    const run = spawnSync(process.execPath, [SCRIPT, "check"], {
      cwd: WEB,
      encoding: "utf8",
      env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browsers },
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("cannot launch its Chromium");
    expect(run.stderr).toContain(join(browsers, `chromium_headless_shell-${shell.revision}`));
  });

  test("an unknown mode is a usage error", () => {
    const run = spawnSync(process.execPath, [SCRIPT], { cwd: WEB, encoding: "utf8" });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("usage:");
  });
});
