import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { unstable_readConfig } from "wrangler";
import cloudflareConfig, { webBuild } from "./cloudflare.config.ts";
import benchConfig from "./perf/diff-wasm/cloudflare.config.ts";

function source(file: string, env?: string) {
  const config = fileURLToPath(new URL(file, import.meta.url));
  return unstable_readConfig(
    { config, ...(env ? { env } : {}) },
    { hideWarnings: true, useRedirectIfAvailable: false, preserveOriginalMain: true },
  );
}

type Source = ReturnType<typeof source>;
function expectedBindings(c: Source) {
  const bindings: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(c.vars)) bindings[name] = { type: "text", value };
  for (const db of c.d1_databases)
    bindings[db.binding] = { type: "d1", id: db.database_id, name: db.database_name };
  for (const bucket of c.r2_buckets)
    bindings[bucket.binding] = { type: "r2", name: bucket.bucket_name };
  for (const producer of c.queues.producers ?? [])
    bindings[producer.binding] = { type: "queue", name: producer.queue };
  for (const rate of c.ratelimits)
    bindings[rate.name] = {
      type: "rate-limit",
      namespace: rate.namespace_id,
      simple: rate.simple,
    };
  return bindings;
}
function expectedTriggers(c: Source) {
  return [
    ...(c.triggers.crons ?? []).map((schedule) => ({ type: "scheduled", schedule })),
    ...(c.queues.consumers ?? []).map((q) => ({
      type: "queue",
      name: q.queue,
      maxBatchSize: q.max_batch_size,
      maxBatchTimeout: q.max_batch_timeout,
      maxRetries: q.max_retries,
    })),
  ];
}
function expectedObservability(c: Source) {
  return {
    ...c.observability,
    ...(c.observability?.traces
      ? {
          traces: {
            enabled: c.observability.traces.enabled,
            headSamplingRate: c.observability.traces.head_sampling_rate,
          },
        }
      : {}),
  };
}
function entry(c: Source) {
  if (!c.main) throw new Error("Missing source entry");
  return fileURLToPath(new URL(c.main, import.meta.url));
}
afterEach(() => vi.unstubAllEnvs());

test.each(["", "e2e", "production"])(
  "Worker and deploy settings match Wrangler for '%s'",
  (env) => {
    vi.stubEnv("CLOUDFLARE_ENV", env);
    vi.stubEnv("PIXELSLASH_E2E", undefined);
    const c = source("./wrangler.jsonc", env);
    const { worker } = cloudflareConfig();
    const { deploy } = webBuild();
    expect(worker.name).toBe(c.name);
    expect(worker.entrypoint).toBe(entry(c));
    expect(worker.compatibilityDate).toBe(c.compatibility_date);
    expect(worker.compatibilityFlags).toEqual(c.compatibility_flags);
    expect(worker.env).toEqual(expectedBindings(c));
    expect(worker.triggers).toEqual(expectedTriggers(c));
    expect(worker.domains?.map((pattern) => ({ pattern, custom_domain: true }))).toEqual(c.routes);
    expect(worker.observability).toEqual(expectedObservability(c));
    expect(deploy).toEqual({
      name: c.name,
      compatibility_date: c.compatibility_date,
      compatibility_flags: c.compatibility_flags,
      d1_databases: c.d1_databases,
      r2_buckets: c.r2_buckets,
      queues: c.queues,
      ratelimits: c.ratelimits,
      vars: c.vars,
      routes: c.routes,
      observability: c.observability,
      triggers: c.triggers,
      upload_source_maps: c.upload_source_maps,
    });
  },
);

test("only the test run overrides the self-host's vars, keeping empty and omitted limits distinct", () => {
  vi.stubEnv("CLOUDFLARE_ENV", "e2e");
  vi.stubEnv("PIXELSLASH_E2E_STUB_PORT", "4199");
  vi.stubEnv("PIXELSLASH_E2E_SENTRY_PORT", "4200");
  vi.stubEnv("PIXELSLASH_E2E_RENDER_PORT", "4201");
  vi.stubEnv("PIXELSLASH_E2E_DIFF_LIMIT_MPX", undefined);
  vi.stubEnv("PIXELSLASH_E2E", undefined);
  const { vars } = source("./wrangler.jsonc", "e2e");
  expect(webBuild().deploy.vars).toEqual(vars);
  vi.stubEnv("PIXELSLASH_E2E", "1");
  expect(webBuild().deploy.vars).toMatchObject({ DIFF_LIMIT_MPX: vars["DIFF_LIMIT_MPX"] });
  vi.stubEnv("PIXELSLASH_E2E_DIFF_LIMIT_MPX", "");
  const base = "http://localhost:4199";
  const expected = {
    ...vars,
    GITHUB_OAUTH_BASE: base,
    GITHUB_API_BASE: base,
    GOOGLE_OAUTH_BASE: base,
    GOOGLE_CLIENT_ID: "e2e-google-client",
    GOOGLE_CLIENT_SECRET: "e2e-google-secret",
    DIFF_LIMIT_MPX: "",
    SENTRY_RELEASE: "e2e",
    SENTRY_DSN: "http://e2ekey@localhost:4200/1",
    RENDER_URL: "http://localhost:4201/jobs",
    PIXELSLASH_ADMIN_LOGINS: "e2e-octocat",
    PIXELSLASH_PLANS: JSON.stringify({
      "fixture-small": { shotsPerBuild: 5 },
      "fixture-large": {},
    }),
  };
  expect(webBuild().deploy.vars).toEqual(expected);
  const { worker } = cloudflareConfig();
  for (const [key, value] of Object.entries(expected))
    expect(worker.env?.[key]).toEqual({ type: "text", value });
  expect(worker.env?.["DB"]).toBeDefined();
});

test("unknown environments and production test overrides fail closed", () => {
  vi.stubEnv("CLOUDFLARE_ENV", "staging");
  expect(() => cloudflareConfig()).toThrow("Unknown CLOUDFLARE_ENV");
  expect(() => benchConfig()).toThrow("standalone");
  vi.stubEnv("CLOUDFLARE_ENV", "production");
  vi.stubEnv("PIXELSLASH_E2E", "1");
  expect(() => cloudflareConfig()).toThrow("Tests require");
});

test("the diff benchmark reads its own script and flags and has no web bindings", () => {
  vi.stubEnv("CLOUDFLARE_ENV", undefined);
  const c = source("./perf/diff-wasm/wrangler.jsonc");
  expect(benchConfig().worker).toEqual({
    name: c.name,
    entrypoint: c.main,
    compatibilityDate: c.compatibility_date,
    compatibilityFlags: c.compatibility_flags,
  });
});
