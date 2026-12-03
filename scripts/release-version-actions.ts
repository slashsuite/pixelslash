/**
 * Nx release's version actions for `bun run release:prepare`: the stock JS ones, plus a bun.lock
 * refresh. bun.lock carries each workspace package's version, so a bump leaves it stale until the
 * next `bun install`; this rewrites it in the same step, so the release pull request carries both.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import type JsVersionActions from "@nx/js/src/release/version-actions";

// Nx loads this file as ESM, where an import of the CommonJS module would hand back its whole
// `module.exports` as the default; require gives the module the types describe.
const js: unknown = createRequire(import.meta.url)("@nx/js/src/release/version-actions");

function hasClass(mod: unknown): mod is { default: typeof JsVersionActions } {
  return (
    typeof mod === "object" && mod !== null && "default" in mod && typeof mod.default === "function"
  );
}
if (!hasClass(js)) throw new Error("@nx/js/src/release/version-actions has no default class");

export default js.default;

export async function afterAllProjectsVersioned(
  cwd: string,
  { dryRun, verbose }: { dryRun: boolean; verbose: boolean },
) {
  if (dryRun) {
    if (verbose) console.log("Would run `bun install --lockfile-only`, but --dry-run was set.");
  } else {
    execFileSync("bun", ["install", "--lockfile-only"], { cwd, stdio: "inherit" });
  }
  return { changedFiles: ["bun.lock"], deletedFiles: [] };
}
