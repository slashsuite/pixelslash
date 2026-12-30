import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { buildOutput } from "../../build-output.ts";

// The app's Cloudflare plugin, so the diff resolves `#diff-module` to its workerd import as in the app.
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  logLevel: "warn",
  // Under .wrangler, which the app's typecheck, lint and git all leave out.
  build: { outDir: fileURLToPath(new URL("../../.wrangler/diff-wasm-bench", import.meta.url)) },
  plugins: [
    cloudflare({
      types: { generate: false },
      remoteBindings: false,
      persistState: false,
      inspectorPort: false,
    }),
    buildOutput(async () => (await import("./cloudflare.config.ts")).benchBuild()),
  ],
});
