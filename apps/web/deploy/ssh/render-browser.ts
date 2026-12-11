/**
 * The bundle renderer's browser, installed and checked against the Playwright the engine imports
 * (update.sh, `install_render`). Run from the release's `apps/web`, with PLAYWRIGHT_BROWSERS_PATH set:
 *
 *   bun deploy/ssh/render-browser.ts install   the engine's own Playwright CLI installs its Chromium
 *                                              headless shell, with the system packages (as root)
 *   bun deploy/ssh/render-browser.ts check     launches that browser and closes it (as the render
 *                                              user); exit 1, with Playwright's error, when it cannot
 *
 * A release installs only its production dependencies, so `apps/web` has no Playwright of its own,
 * and a bare `bunx playwright install` there fetched `playwright@latest` instead: the newest
 * Chromium build went in, Playwright removed the one the engine's pinned version launches, and every
 * render failed with "Executable doesn't exist". Resolving the CLI from the engine installs the
 * build the renderer asks for, and the check stops a deploy from starting a renderer without it.
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The directory of the `playwright` package the engine resolves, so the one bun.lock pins for it. */
export function enginePlaywright(from = fileURLToPath(new URL(".", import.meta.url))): string {
  const engine = Bun.resolveSync("@slashsuite/pixelslash-engine/package.json", from);
  return dirname(Bun.resolveSync("playwright/package.json", engine));
}

function install(): number {
  const cli = join(enginePlaywright(), "cli.js");
  const args = [cli, "install", "--with-deps", "chromium-headless-shell"];
  return spawnSync(process.execPath, args, { stdio: "inherit" }).status ?? 1;
}

async function check(): Promise<number> {
  const dir = enginePlaywright();
  const { version } = (await Bun.file(join(dir, "package.json")).json()) as { version: string };
  const { chromium } = (await import(join(dir, "index.js"))) as typeof import("playwright");
  try {
    const browser = await chromium.launch({ headless: true });
    console.log(`render browser: Playwright ${version}, Chromium ${browser.version()}`);
    await browser.close();
    return 0;
  } catch (error) {
    console.error(`render browser: Playwright ${version} cannot launch its Chromium: ${String(error)}`);
    return 1;
  }
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode === "install") process.exit(install());
  if (mode === "check") process.exit(await check());
  console.error("usage: bun deploy/ssh/render-browser.ts install|check");
  process.exit(2);
}
