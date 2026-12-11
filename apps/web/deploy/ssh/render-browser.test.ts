import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { playwrightCli } from "@slashsuite/pixelslash-engine";
import { afterEach, describe, expect, test } from "vitest";

const SCRIPT = fileURLToPath(new URL("./render-browser.ts", import.meta.url));
const WEB = fileURLToPath(new URL("../..", import.meta.url));

let browsers = "";
afterEach(() => {
  if (browsers) rmSync(browsers, { recursive: true, force: true });
  browsers = "";
});

/** The headless shell revision the engine's Playwright launches, from its playwright-core. */
function shellRevision(): string {
  const core = dirname(Bun.resolveSync("playwright-core/package.json", dirname(playwrightCli())));
  const text = readFileSync(join(core, "browsers.json"), "utf8");
  const match = /"name": "chromium-headless-shell",\s*"revision": "(\d+)"/.exec(text);
  if (!match?.[1]) throw new Error("no chromium-headless-shell revision in browsers.json");
  return match[1];
}

describe("render-browser.ts", () => {
  test("check fails, naming the Chromium build the engine needs, when that build is not installed", () => {
    browsers = mkdtempSync(join(tmpdir(), "render-browsers-"));
    const run = spawnSync(process.execPath, [SCRIPT, "check"], {
      cwd: WEB,
      encoding: "utf8",
      env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browsers },
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("the engine's Chromium cannot launch");
    expect(run.stderr).toContain(join(browsers, `chromium_headless_shell-${shellRevision()}`));
  });

  test("an unknown mode is a usage error", () => {
    const run = spawnSync(process.execPath, [SCRIPT], { cwd: WEB, encoding: "utf8" });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("usage:");
  });
});
