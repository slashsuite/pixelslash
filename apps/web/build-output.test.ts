import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { publishBuild } from "./build-output.ts";

let root = "";
let dir = "";
let dist = "";
const worker = { name: "fixture", entrypoint: "src/worker.ts", compatibilityDate: "2025-09-02" };
const deploy = { name: worker.name, d1_databases: [{ migrations_dir: "drizzle" }] };
const files = {
  entries: ["entry.js"],
  worker: ["entry.js", "chunk.js", "diff.wasm"],
  client: ["client.js", "style.css"],
};
const manifest = {
  type: "partial",
  mainModule: "entry.js",
  modules: { "diff.wasm": { type: "wasm" } },
};

const workerConfig = { name: worker.name, compatibilityDate: worker.compatibilityDate, manifest };

function publish() {
  publishBuild(root, dist, { worker, deploy }, files);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "worker-output-"));
  dist = join(root, "dist");
  dir = join(root, ".cloudflare/output/v1/workers/default");
  mkdirSync(join(dir, "bundle"), { recursive: true });
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "worker.config.json"), JSON.stringify(workerConfig));
  for (const file of files.worker) writeFileSync(join(dir, "bundle", file), file);
  writeFileSync(join(dir, "assets/client.js"), "client");
  writeFileSync(join(dir, "assets/style.css"), "body {}");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("Wrangler and the self-host get the emitted entry, Wasm and client, without old chunks", () => {
  mkdirSync(join(dist, "server"), { recursive: true });
  writeFileSync(join(dist, "server/old.js"), "stale");
  publish();
  expect(() => readFileSync(join(dist, "server/old.js"))).toThrow(/ENOENT/);
  for (const file of files.worker)
    expect(readFileSync(join(dist, "server", file), "utf8")).toBe(file);
  expect(readFileSync(join(dist, "client/style.css"), "utf8")).toBe("body {}");
  expect(JSON.parse(readFileSync(join(dist, "server/wrangler.json"), "utf8"))).toMatchObject({
    name: worker.name,
    main: "entry.js",
    assets: { directory: "../client" },
    no_bundle: true,
    d1_databases: [{ migrations_dir: "../../drizzle" }],
  });
  expect(JSON.parse(readFileSync(join(root, ".wrangler/deploy/config.json"), "utf8"))).toEqual({
    configPath: "../../dist/server/wrangler.json",
    auxiliaryWorkers: [],
  });
});

test("another Worker makes the output ambiguous", () => {
  cpSync(dir, join(dir, "../another"), { recursive: true });
  expect(publish).toThrow("Expected only default");
});

test("an output from a different environment is rejected", () => {
  writeFileSync(
    join(dir, "worker.config.json"),
    JSON.stringify({ ...workerConfig, name: "other" }),
  );
  expect(publish).toThrow("Stale");
});

test.each([
  "bundle/entry.js",
  "bundle/chunk.js",
  "bundle/diff.wasm",
  "assets/client.js",
  "assets/style.css",
  "worker.config.json",
])("rejects missing %s", (file) => {
  rmSync(join(dir, file));
  expect(publish).toThrow(/ENOENT|Missing output file/);
});

test.each(["bundle/stale.js", "assets/stale.css"])("rejects unexpected %s", (file) => {
  writeFileSync(join(dir, file), "stale");
  expect(publish).toThrow("Unexpected output file");
});
