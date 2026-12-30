import { fileURLToPath } from "node:url";
import type { CloudflareConfig } from "@cloudflare/vite-plugin";
import { experimental_readRawConfig } from "wrangler";

export function benchBuild() {
  const config = fileURLToPath(new URL("./wrangler.jsonc", import.meta.url));
  const { rawConfig } = experimental_readRawConfig({ config }, { useRedirectIfAvailable: false });
  const {
    $schema: _schema,
    main,
    name,
    compatibility_date,
    compatibility_flags,
    ...unsupported
  } = rawConfig;
  if (
    !main ||
    !name ||
    !compatibility_date ||
    Object.keys(unsupported).length ||
    process.env["CLOUDFLARE_ENV"]
  ) {
    throw new Error("Expected a standalone benchmark Worker without bindings or environments");
  }
  const worker = {
    name,
    entrypoint: main,
    compatibilityDate: compatibility_date,
    compatibilityFlags: compatibility_flags,
  };
  return { worker, deploy: { name, compatibility_date, compatibility_flags } };
}

export default function cloudflareConfig(): CloudflareConfig {
  return { worker: benchBuild().worker };
}
