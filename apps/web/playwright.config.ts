import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";
import { SENTRY_INGEST, SENTRY_PORT, SERVER, SERVER_PORT, STUB, STUB_PORT } from "./e2e/ports";
import { SIGNED_IN } from "./e2e/session";

// The web server starts before `globalSetup` scopes TMPDIR, so it gets its own under .wrangler/e2e,
// which the next run clears: miniflare and wrangler leave nothing in /tmp.
const SERVER_TMP = fileURLToPath(new URL(".wrangler/e2e/tmp", import.meta.url));

// `PIXELSLASH_E2E_DEV=1` serves with `vite dev` instead of a production build, so the server diff
// (the wasm diff in workerd) is also run through the dev module graph (ob 1625).
const dev = process.env["PIXELSLASH_E2E_DEV"] === "1";

// Journeys only, against a local production build signing in through a GitHub stub (docs/testing.md
// says what goes here and what goes lower). Each run starts from an empty local D1 (`.wrangler/e2e`).
export default defineConfig({
  testDir: "./e2e",
  globalSetup: "../../scripts/test-tmp-scope.ts",
  forbidOnly: !!process.env["CI"],
  // A failure is a bug or a flake to fix, never retried past (AGENTS.md, "Flaky tests come first").
  retries: 0,
  reporter: process.env["CI"] ? [["github"], ["html", { open: "never" }]] : "list",
  // One local D1 holds every spec's rows: concurrent writers fail with SQLITE_BUSY.
  workers: 1,
  // A failure keeps its trace and `error-context.md` in test-results, which CI uploads with
  // playwright-report (ci.yml). There are no retries, so `on-first-retry` would never record anything.
  use: { baseURL: SERVER, trace: "retain-on-failure" },
  projects: [
    // Signs in once and saves the session. Not `/.*\.setup\.ts/`: dogfood-orgs.setup.ts is a capture
    // setup, not part of this run.
    { name: "setup", testMatch: /signed-in\.setup\.ts/, use: { ...devices["Desktop Chrome"] } },
    {
      name: "desktop",
      dependencies: ["setup"],
      // pages.spec.ts is the phone's page loop; snapshot-phone.spec.ts, the phone's snapshot bar.
      testIgnore: /(pages|snapshot-phone)\.spec\.ts/,
      use: { ...devices["Desktop Chrome"], storageState: SIGNED_IN },
    },
    // Chromium at a phone's size and touch: the page loop, which opens every route once, and the
    // snapshot page's sticky bar.
    {
      name: "phone",
      dependencies: ["setup"],
      testMatch: /(pages|snapshot-phone)\.spec\.ts/,
      use: { ...devices["iPhone 15"], browserName: "chromium", storageState: SIGNED_IN },
    },
  ],
  webServer: [
    {
      command: "bun e2e/github-stub.ts",
      env: { PIXELSLASH_E2E_STUB_PORT: String(STUB_PORT) },
      url: `${STUB}/health`,
      reuseExistingServer: false,
    },
    {
      command: "bun e2e/sentry-ingest.ts",
      env: { PIXELSLASH_E2E_SENTRY_PORT: String(SENTRY_PORT) },
      url: `${SENTRY_INGEST}/health`,
      reuseExistingServer: false,
    },
    {
      command: [
        "rm -rf .wrangler/e2e",
        "mkdir -p .wrangler/e2e/tmp",
        ...(dev ? [] : ["bun run build"]),
        "wrangler d1 migrations apply DB --local --env e2e --persist-to .wrangler/e2e",
        `vite ${dev ? "dev" : "preview"} --host 127.0.0.1 --port ${SERVER_PORT} --strictPort`,
      ].join(" && "),
      env: {
        PIXELSLASH_E2E: "1",
        CLOUDFLARE_ENV: "e2e",
        TMPDIR: SERVER_TMP,
        // `vite.config.ts` points the worker at this port instead of the one in `wrangler.jsonc`.
        PIXELSLASH_E2E_STUB_PORT: String(STUB_PORT),
        // And at this error sink, with the DSN the Worker and the browser report to (PS-227).
        PIXELSLASH_E2E_SENTRY_PORT: String(SENTRY_PORT),
      },
      // Playwright counts any 2xx-403 answer on the port as "up", and `wrangler d1 migrations apply`
      // above starts a dozen miniflare servers on random loopback ports, which can be this one
      // (they answer 200 and 403). The tests then start while vite is still migrating and get
      // ERR_CONNECTION_REFUSED once that server exits (PS-327). So both runs are ready when vite
      // itself says it listens on this port, which nothing else prints: `vite preview` prints the
      // same `Local:` line as `vite dev` (vite's `server.printUrls()` in `dist/node/cli.js`).
      wait: { stdout: new RegExp(`Local:\\s+http://127\\.0\\.0\\.1:${SERVER_PORT}/`) },
      reuseExistingServer: false,
      timeout: 300_000,
    },
  ],
});
