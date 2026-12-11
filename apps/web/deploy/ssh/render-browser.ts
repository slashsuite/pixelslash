/**
 * The bundle renderer's browser, installed and checked with the Playwright the engine captures with
 * (update.sh, `install_render`). Run from the release's `apps/web`, with PLAYWRIGHT_BROWSERS_PATH set:
 *
 *   bun deploy/ssh/render-browser.ts install   the engine's Playwright CLI installs its Chromium
 *                                              headless shell, with the system packages (as root)
 *   bun deploy/ssh/render-browser.ts check     the engine launches that browser and closes it (as
 *                                              the render user); exit 1, with the reason, when it cannot
 *
 * A release installs only its production dependencies, so `apps/web` has no Playwright of its own,
 * and a bare `bunx playwright install` there fetched `playwright@latest` instead: the newest
 * Chromium build went in, Playwright removed the one the engine's pinned version launches, and every
 * render failed with "Executable doesn't exist". The engine's own CLI installs the build the renderer
 * asks for, and the check stops a deploy from starting a renderer without it.
 */
import { spawnSync } from "node:child_process";
import { INSTALL_NAMES, launchChromium, playwrightCli } from "@slashsuite/pixelslash-engine";

function install(): number {
  const args = [playwrightCli(), "install", "--with-deps", INSTALL_NAMES.chromium];
  return spawnSync(process.execPath, args, { stdio: "inherit" }).status ?? 1;
}

async function check(): Promise<number> {
  try {
    const browser = await launchChromium();
    process.stdout.write(`render browser: Chromium ${browser.version()} launches\n`);
    await browser.close();
    return 0;
  } catch (error) {
    process.stderr.write(`render browser: the engine's Chromium cannot launch: ${String(error)}\n`);
    return 1;
  }
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode === "install") process.exit(install());
  if (mode === "check") process.exit(await check());
  process.stderr.write("usage: bun deploy/ssh/render-browser.ts install|check\n");
  process.exit(2);
}
