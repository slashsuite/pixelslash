/**
 * Build the `pixelslash` npm package (PS-255) into `packages/cli`: `dist/index.js`, one bundle with
 * `@slashsuite/pixelslash-engine` inlined, `dist/diff-worker.js` (the diff pool's worker), and the files beside it that the tarball ships (`wasm/diff.wasm`, which
 * the bundle reads at `../wasm/diff.wasm` from itself, and the licence). What the package depends on at
 * run time is not bundled: `playwright` is a peer, the rest are its `dependencies`. `bun run build:cli`.
 */
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const pkg = join(root, "packages/cli");

const pkgJson: unknown = await Bun.file(join(pkg, "package.json")).json();

/** The package names under `field` of the CLI's package.json; throws when it has none. */
function namesIn(field: string): string[] {
  const deps: unknown =
    typeof pkgJson === "object" && pkgJson !== null ? Reflect.get(pkgJson, field) : undefined;
  if (typeof deps !== "object" || deps === null)
    throw new Error(`packages/cli/package.json has no ${field}`);
  return Object.keys(deps);
}

rmSync(join(pkg, "dist"), { recursive: true, force: true });
const result = await Bun.build({
  // The diff pool's worker is its own entry: the pool starts it from `dist/diff-worker.js`, beside
  // the bundle, and each worker reads `../wasm/diff.wasm` from itself as the bundle does.
  entrypoints: [join(pkg, "src/index.ts"), join(root, "packages/engine/src/diff-worker.ts")],
  outdir: join(pkg, "dist"),
  naming: "[name].[ext]",
  target: "bun",
  // Everything packages/cli/package.json lists as a dependency or peer stays an import (the MCP SDK
  // and Sentry are loaded on demand); `@slashsuite/pixelslash-engine` is the one thing that is inlined.
  external: [...namesIn("dependencies"), ...namesIn("peerDependencies")],
});
if (!result.success) {
  for (const log of result.logs) console.error(log.message);
  throw new Error("bun build failed");
}

mkdirSync(join(pkg, "wasm"), { recursive: true });
copyFileSync(join(root, "packages/engine/wasm/diff.wasm"), join(pkg, "wasm/diff.wasm"));
for (const file of ["LICENSE", "NOTICE"]) copyFileSync(join(root, file), join(pkg, file));
