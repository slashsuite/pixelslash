import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { type Plugin, defineConfig } from "vite";
import { buildOutput } from "./build-output.ts";
import { buildCommit } from "./build-commit.ts";
import { freshConnectionPerRequest } from "./src/preview/fresh-connection.ts";

// The Playwright run keeps its local D1/R2 apart, so it never touches dev data.
const e2e = process.env["PIXELSLASH_E2E"] === "1";

const SYNC_INFLATE = fileURLToPath(new URL("./src/diff/pngjs-sync-inflate.cjs", import.meta.url));

/**
 * pngjs decodes a PNG with a wrapper around `zlib.Inflate`, which workerd implements as a class
 * it will not let pngjs call as a function. Only the server needs the swap; see the shim.
 */
function swapSyncInflate(source: string, importer: string | undefined): string | null {
  if (!importer?.includes("pngjs")) return null;
  const wrapper = source === "./sync-inflate" || source === "./sync-inflate.js";
  return wrapper ? SYNC_INFLATE : null;
}

/** The build resolves pngjs through this plugin. */
export const pngjsSyncInflate: Plugin = {
  name: "pngjs-sync-inflate",
  enforce: "pre",
  resolveId: swapSyncInflate,
};

/**
 * Which build this is (`src/auth/stub-guard.ts`): `vite dev` is dev, a `CLOUDFLARE_ENV=e2e` build is
 * the test build (Playwright and the LAN self-host), and any other is production, which refuses to
 * start pointed at the GitHub stand-in (PS-250).
 */
function buildKind(command: "serve" | "build"): string {
  if (command === "serve") return "dev";
  return process.env["CLOUDFLARE_ENV"] === "e2e" ? "test" : "production";
}

export default defineConfig(({ command }) => ({
  define: {
    PIXELSLASH_BUILD_KIND: JSON.stringify(buildKind(command)),
    // The root route's `build-commit` meta (build-commit.ts).
    PIXELSLASH_BUILD_COMMIT: JSON.stringify(buildCommit()),
  },
  resolve: { tsconfigPaths: true },
  // `vite dev` pre-bundles pngjs, and that bundling does not run Vite's resolver plugins: it needs
  // the same swap of its own (ob 1625).
  environments: {
    ssr: {
      optimizeDeps: {
        rolldownOptions: {
          plugins: [{ name: "pngjs-sync-inflate", resolveId: swapSyncInflate }],
        },
      },
    },
  },
  plugins: [
    pngjsSyncInflate,
    freshConnectionPerRequest(),
    cloudflare({
      viteEnvironment: { name: "ssr" },
      types: { generate: false },
      remoteBindings: false,
      // Plugin 2 defaults to .cloudflare/state. Keep sharing Wrangler's local D1 and R2.
      persistState: {
        path: e2e ? (process.env["PIXELSLASH_E2E_STATE"] ?? ".wrangler/e2e") : ".wrangler/state",
      },
      // The plugin probes for a free debugger port starting at 9229 and two runs probing at once
      // both get it (EADDRINUSE). Nothing in e2e attaches a debugger.
      ...(e2e ? { inspectorPort: false } : {}),
    }),
    buildOutput(async () => (await import("./cloudflare.config.ts")).webBuild()),
    tailwindcss(),
    tanstackStart(),
    viteReact(),
  ],
}));
