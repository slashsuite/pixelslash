import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { WorkerConfig } from "@cloudflare/vite-plugin";
import type { Plugin } from "vite";

type Build = {
  worker: WorkerConfig;
  deploy: { name: string; d1_databases?: { migrations_dir?: string }[] };
};

type Emitted = { entries: string[]; worker: string[]; client: string[] };

function filesIn(dir: string) {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((file) => {
    const stat = lstatSync(join(dir, file));
    if (stat.isDirectory()) return false;
    if (!stat.isFile()) throw new Error(`Unexpected output file: ${file}`);
    return true;
  });
}

function checkFiles(dir: string, expected: string[]) {
  const paths = new Set(expected.map((file) => resolve(dir, file)));
  for (const file of filesIn(dir)) {
    if (!paths.delete(resolve(dir, file))) throw new Error(`Unexpected output file: ${file}`);
  }
  if (paths.size) throw new Error(`Missing output file: ${[...paths][0]}`);
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function singleDirectory(path: string, name: string) {
  if (!isDeepStrictEqual(readdirSync(path), [name]))
    throw new Error(`Expected only ${name} in ${path}`);
  return join(path, name);
}

// Cloudflare cleans its output before building. Check the manifest against this invocation's
// Rollup entry and modules, not a guessed filename or the last build in dist.
function checkBuild(root: string, build: Build, files: Emitted) {
  const output = singleDirectory(join(root, ".cloudflare/output"), "v1");
  const dir = singleDirectory(join(output, "workers"), "default");
  const bundle = join(dir, "bundle");
  if (files.entries.length !== 1)
    throw new Error(`Expected one Worker entry, found ${files.entries.length}`);
  const [mainModule] = files.entries;
  const wasm = files.worker.filter((file) => file.endsWith(".wasm"));
  if (!mainModule || !wasm.length) throw new Error("Missing Worker entry or Wasm module");
  const modules = Object.fromEntries(wasm.map((path) => [path, { type: "wasm" }]));
  const { entrypoint: _entrypoint, ...worker } = build.worker;
  const expected: unknown = JSON.parse(
    JSON.stringify({ ...worker, manifest: { type: "partial", mainModule, modules } }),
  );
  if (!isDeepStrictEqual(readJson(join(dir, "worker.config.json")), expected))
    throw new Error("Stale or unexpected Cloudflare Worker manifest");
  checkFiles(bundle, files.worker);
  return { dir, bundle, mainModule };
}

export function publishBuild(root: string, outDir: string, build: Build, files: Emitted) {
  const { dir, bundle, mainModule } = checkBuild(root, build, files);
  const web = "d1_databases" in build.deploy;
  const allowed = web
    ? [join(root, "dist"), join(root, ".wrangler/stub-refusal")]
    : [resolve(root, "../../.wrangler/diff-wasm-bench")];
  if (!allowed.includes(outDir)) throw new Error("Unexpected Worker output directory");
  const server = join(outDir, web ? "server" : build.worker.name.replaceAll("-", "_"));
  const client = join(outDir, "client");
  const assets = join(dir, "assets");
  if (web && !files.client.length) throw new Error("Missing client assets");
  if (web) checkFiles(assets, files.client);
  const d1_databases = build.deploy.d1_databases?.map((db) => ({
    ...db,
    ...(db.migrations_dir
      ? { migrations_dir: relative(server, resolve(root, db.migrations_dir)) }
      : {}),
  }));
  const config = {
    ...build.deploy,
    d1_databases,
    main: mainModule,
    no_bundle: true,
    rules: [{ type: "ESModule", globs: ["**/*.js", "**/*.mjs"] }],
    ...(web ? { assets: { directory: relative(server, client) } } : {}),
  };
  rmSync(server, { recursive: true, force: true });
  cpSync(bundle, server, { recursive: true });
  if (web) {
    rmSync(client, { recursive: true, force: true });
    cpSync(assets, client, { recursive: true });
  }
  const path = join(server, "wrangler.json");
  writeFileSync(path, JSON.stringify(config));
  const redirect = join(root, ".wrangler/deploy");
  mkdirSync(redirect, { recursive: true });
  writeFileSync(
    join(redirect, "config.json"),
    JSON.stringify({ configPath: relative(redirect, path), auxiliaryWorkers: [] }),
  );
}

/** Vite preview uses .cloudflare/output. Wrangler and the self-host still consume the same build in dist. */
export function buildOutput(load: () => Promise<Build>): Plugin {
  const files: Emitted = { entries: [], worker: [], client: [] };
  return {
    name: "pixelslash-build-output",
    apply: "build",
    enforce: "post",
    sharedDuringBuild: true,
    writeBundle(_options, bundle) {
      for (const file of Object.values(bundle)) {
        if (this.environment.name === "client") files.client.push(file.fileName);
        else if (!file.fileName.endsWith(".css")) {
          // Vite also lists client CSS in the SSR bundle, then removes it from the Worker.
          files.worker.push(file.fileName);
          if (file.type === "chunk" && file.isEntry) files.entries.push(file.fileName);
        }
      }
    },
    buildApp: {
      order: "post",
      async handler({ config }) {
        if (
          files.client.length &&
          config.publicDir &&
          config.build.copyPublicDir &&
          existsSync(config.publicDir)
        )
          files.client.push(...filesIn(config.publicDir));
        // Load Wrangler only for builds. Config readers such as Knip cannot run Miniflare through Jiti.
        publishBuild(config.root, resolve(config.root, config.build.outDir), await load(), files);
      },
    },
  };
}
