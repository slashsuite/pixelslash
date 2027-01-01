import { expect, test, vi } from "vitest";
import { testDb, memoryD1 } from "#/test/store";
import * as worker from "./env";

const bindings: { env: Record<string, unknown> } = vi.hoisted(() => ({ env: {} }));
vi.mock("cloudflare:workers", () => bindings);

const bases = {
  GITHUB_OAUTH_BASE: "https://github.com",
  GITHUB_API_BASE: "https://api.github.com",
};

test("Worker config reads replacement bindings and defaults to production", async () => {
  bindings.env = { ...bases };
  expect(worker.startRefusal()).toBeNull();
  bindings.env.GITHUB_API_BASE = "https://stub.invalid";
  expect(worker.startRefusal()).toContain("GITHUB_API_BASE is https://stub.invalid");
  bindings.env = { ...bases };
  expect(worker.githubConfig).toThrow("GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET must be set");
  expect(worker.imageSigningSecret).toThrow("IMAGE_SIGNING_SECRET must be set to sign image URLs");
  expect(worker.googleConfig()).toBeNull();
  expect(worker.githubChecksConfigured()).toBe(false);
  expect(worker.sentryConfig()).toBeNull();
  expect(worker.renderDispatch()).toBeUndefined();
  expect(worker.defaultDiffLocation()).toBe("server");
  expect(worker.diffLimitMpx()).toBeUndefined();
  expect(worker.retentionDelete()).toBe(false);
  expect(worker.modelHosts()).toEqual({ allowPrivate: false });
  await expect(worker.modelFetch()("http://127.0.0.1", {})).rejects.toThrow("loopback");
  bindings.env = {
    ...bases,
    GOOGLE_OAUTH_BASE: "https://stub.invalid",
    GOOGLE_CLIENT_ID: "google",
    GOOGLE_CLIENT_SECRET: "secret",
    GITHUB_CLIENT_ID: "client",
    GITHUB_CLIENT_SECRET: "secret",
    IMAGE_SIGNING_SECRET: "image",
    SENTRY_RELEASE: " abc ",
    SENTRY_DSN: " dsn ",
    RENDER_URL: "https://render.invalid",
    DEFAULT_DIFF_LOCATION: "ci",
    DIFF_LIMIT_MPX: "24.5",
    PIXELSLASH_RETENTION_DELETE: "true",
    PIXELSLASH_ALLOW_PRIVATE_MODEL_HOSTS: "1",
  };
  expect(worker.startRefusal()).toBe(
    "refusing to start: GOOGLE_OAUTH_BASE is https://stub.invalid, but a production build signs in with Google itself (leave it empty). Another base is the e2e stand-in, which lets anyone sign in as anyone.",
  );
  expect(worker.githubConfig()).toEqual({
    clientId: "client",
    clientSecret: "secret",
    oauthBase: bases.GITHUB_OAUTH_BASE,
    apiBase: bases.GITHUB_API_BASE,
  });
  expect(worker.imageSigningSecret()).toBe("image");
  expect(worker.googleConfig()?.clientId).toBe("google");
  bindings.env.PIXELSLASH_ALLOWED_GITHUB_LOGINS = "one";
  expect(worker.googleConfig()).toBeNull();
  expect(worker.sentryConfig()).toEqual({ dsn: "dsn", environment: "dev", release: "abc" });
  expect(worker.releaseSha()).toBe("abc");
  expect(worker.renderDispatch()).toEqual({ url: "https://render.invalid" });
  expect(worker.defaultDiffLocation()).toBe("ci");
  expect(worker.diffLimitMpx()).toBe(24.5);
  expect(worker.retentionDelete()).toBe(true);
  expect(worker.modelHosts()).toEqual({ allowPrivate: true });
});

test("plans warn once and GitHub clients survive changes only while configured", () => {
  using warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const db = testDb();
  bindings.env = { PIXELSLASH_PLANS: "invalid", GITHUB_STATUS_TOKEN: "token" };
  expect(worker.plans()).toEqual(new Map());
  expect(worker.checkRunDeps(db).app).toBeNull();
  const token = worker.checkRunDeps(db).token;
  expect(token).toBeTruthy();
  bindings.env = {
    PIXELSLASH_PLANS: "invalid again",
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: "key",
    GITHUB_STATUS_TOKEN: "other",
  };
  expect(worker.plans()).toEqual(new Map());
  expect(warning).toHaveBeenCalledExactlyOnceWith(
    "PIXELSLASH_PLANS is not JSON; treating it as no plans",
  );
  const deps = worker.checkRunDeps(db);
  expect(deps.db).toBe(db);
  expect(deps.token).toBe(token);
  expect(deps.app).toBeTruthy();
  bindings.env.GITHUB_APP_PRIVATE_KEY = "other";
  expect(worker.checkRunDeps(db).app).toBe(deps.app);
  bindings.env = {};
  expect(worker.checkRunDeps(db).app).toBeNull();
  expect(worker.checkRunDeps(db).token).toBeNull();
});

test("D1 size reads distinguish a reported size, missing metadata and query failure", async () => {
  bindings.env = { DB: memoryD1().d1 };
  expect(worker.database()).toBeDefined();
  const run = vi
    .fn()
    .mockResolvedValueOnce({ meta: { size_after: 123 } })
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(new Error("offline"));
  const prepare = vi.fn(() => ({ run }));
  bindings.env = { DB: { prepare } };
  expect(await worker.databaseBytes()).toEqual({ ok: true, value: 123 });
  expect(prepare).toHaveBeenCalledExactlyOnceWith("select 1");
  expect(await worker.databaseBytes()).toEqual({
    ok: false,
    why: "the D1 binding did not report a size (meta.size_after)",
  });
  expect(await worker.databaseBytes()).toEqual({
    ok: false,
    why: "the size query failed: offline",
  });
});

test("R2 reads and service identities follow the current bindings", async () => {
  const body = new ReadableStream();
  const get = vi.fn(async () => ({ body }));
  const api = { limit: vi.fn() },
    signIn = { limit: vi.fn() },
    queue = { sendBatch: vi.fn() };
  bindings.env = { BLOBS: { get }, EXPLAIN: queue, API_RATE_LIMIT: api, SIGNIN_RATE_LIMIT: signIn };
  expect(await worker.blobStore().get("one")).toBe(body);
  expect(await worker.sweepStore().get("two")).toBe(body);
  expect(get.mock.calls).toEqual([["one"], ["two"]]);
  expect(worker.apiRateLimit()).toBe(api);
  expect(worker.signInRateLimit()).toBe(signIn);
  expect(worker.explainQueue()).toBe(queue);
  const replacement = { sendBatch: vi.fn() };
  bindings.env = { BLOBS: { get: async () => null }, EXPLAIN: replacement };
  expect(worker.explainQueue()).toBe(replacement);
  expect(await worker.blobStore().get("one")).toBeNull();
  expect(worker.apiRateLimit()).toBeUndefined();
  expect(worker.signInRateLimit()).toBeUndefined();
});
