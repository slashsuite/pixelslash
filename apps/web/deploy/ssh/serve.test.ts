import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { assert, expect, onTestFinished, test } from "vitest";
import { workerOptions } from "./serve";

// Since 2025-04-01 a navigation prefers the asset fallback unless the Worker opts out.
// A local SPA fallback makes both compatibility settings observable on the same URL.
test.each([
  { date: "2025-03-31", flags: ["nodejs_compat"], expected: "worker" },
  { date: "2025-09-02", flags: ["nodejs_compat"], expected: "asset" },
  {
    date: "2025-09-02",
    flags: ["nodejs_compat", "assets_navigation_has_no_effect"],
    expected: "worker",
  },
])("asset routing on $date with $flags", async ({ date, flags, expected }) => {
  const dist = mkdtempSync(join(tmpdir(), "self-host-"));
  onTestFinished(() => rmSync(dist, { recursive: true, force: true }));
  mkdirSync(join(dist, "server"));
  mkdirSync(join(dist, "client"));
  writeFileSync(join(dist, "client/index.html"), "asset");
  writeFileSync(
    join(dist, "server/main.js"),
    'export default { fetch() { return new Response("worker") } }',
  );
  const worker = workerOptions(
    { main: "main.js", compatibility_date: date, compatibility_flags: flags },
    {},
    dist,
  );
  const options = convertV4MiniflareOptions({
    cf: false,
    host: "127.0.0.1",
    port: 0,
    workers: [worker],
  });
  const config = options.workers[0]?.config;
  expect(config).toMatchObject({ compatibilityDate: date, compatibilityFlags: flags });
  assert.isDefined(config?.assets);
  config.assets.notFoundHandling = "single-page-application";
  const mf = new Miniflare(options);
  onTestFinished(() => mf.dispose());
  const response = await fetch(new URL("/missing", await mf.ready), {
    headers: { "Sec-Fetch-Mode": "navigate" },
  });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(expected);
});
