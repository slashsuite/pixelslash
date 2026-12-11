import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

const SCRIPT = fileURLToPath(new URL("./render-browser.ts", import.meta.url));
const WEB = fileURLToPath(new URL("../..", import.meta.url));

let browsers = "";
afterEach(() => {
  if (browsers) rmSync(browsers, { recursive: true, force: true });
  browsers = "";
});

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
    expect(run.stderr).toContain(join(browsers, "chromium_headless_shell-"));
  });
});
