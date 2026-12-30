import { fileURLToPath } from "node:url";
import type { CloudflareConfig, WorkerConfig } from "@cloudflare/vite-plugin";
import { experimental_readRawConfig, unstable_readConfig, type Unstable_Config } from "wrangler";

const config = fileURLToPath(new URL("./wrangler.jsonc", import.meta.url));

/**
 * The e2e run's GitHub stand-in listens on a free port picked per run (`e2e/ports.ts`), so the
 * URLs in `wrangler.jsonc` (:4174, for running the stand-in by hand) are replaced with it. A run
 * with `PIXELSLASH_E2E_DIFF_LIMIT_MPX` set gets that pixel limit instead of the LAN's (empty is none). A run
 * with `PIXELSLASH_E2E_SENTRY_PORT` also gets a DSN pointing at that ingest stand-in (PS-227), and one
 * with `PIXELSLASH_E2E_RENDER_PORT` a bundle renderer there (`RENDER_URL`, the local-build suite's).
 */
function stubVars() {
  const port = process.env["PIXELSLASH_E2E_STUB_PORT"];
  if (!port || process.env["PIXELSLASH_E2E"] !== "1") return {};
  const base = `http://localhost:${port}`;
  const limit = process.env["PIXELSLASH_E2E_DIFF_LIMIT_MPX"];
  const sentryPort = process.env["PIXELSLASH_E2E_SENTRY_PORT"];
  const renderPort = process.env["PIXELSLASH_E2E_RENDER_PORT"];
  return {
    GITHUB_OAUTH_BASE: base,
    GITHUB_API_BASE: base,
    // Sign in with Google (PS-274) against the same stand-in; fixed test values, never real ones.
    GOOGLE_CLIENT_ID: "e2e-google-client",
    GOOGLE_CLIENT_SECRET: "e2e-google-secret",
    GOOGLE_OAUTH_BASE: base,
    ...(limit === undefined ? {} : { DIFF_LIMIT_MPX: limit }),
    // The stub GitHub user (e2e/github-stub.ts) is the operator in the Playwright run; the rival and a visitor are not (PS-330).
    PIXELSLASH_ADMIN_LOGINS: "e2e-octocat",
    // Made-up plans for the operator's plans section; a deployment's real ones are a secret.
    PIXELSLASH_PLANS: JSON.stringify({
      "fixture-small": { shotsPerBuild: 5 },
      "fixture-large": {},
    }),
    SENTRY_RELEASE: "e2e",
    // The run's own Sentry ingest stand-in (PS-227), so the e2e reports to a sink it can read.
    ...(sentryPort ? { SENTRY_DSN: `http://e2ekey@localhost:${sentryPort}/1` } : {}),
    ...(renderPort ? { RENDER_URL: `http://localhost:${renderPort}/jobs` } : {}),
  };
}

// Only translate settings we understand. A newly added binding must reach both outputs.
function only(value: object | undefined, ...keys: string[]) {
  for (const key of Object.keys(value ?? {})) {
    if (!keys.includes(key)) throw new Error(`Unsupported Wrangler setting: ${key}`);
  }
}

function readWeb() {
  const env = process.env["CLOUDFLARE_ENV"];
  if (env && env !== "production" && env !== "e2e")
    throw new Error(`Unknown CLOUDFLARE_ENV: ${env}`);
  if (process.env["PIXELSLASH_E2E"] === "1" && env !== "e2e")
    throw new Error("Tests require CLOUDFLARE_ENV=e2e");
  const { rawConfig } = experimental_readRawConfig({ config }, { useRedirectIfAvailable: false });
  const settings = [
    "d1_databases",
    "r2_buckets",
    "queues",
    "ratelimits",
    "vars",
    "observability",
    "routes",
  ];
  only(
    rawConfig,
    "$schema",
    "name",
    "main",
    "compatibility_date",
    "compatibility_flags",
    "triggers",
    "upload_source_maps",
    "env",
    ...settings,
  );
  if (env) {
    const named = rawConfig.env?.[env];
    if (!named) throw new Error(`Missing Wrangler environment: ${env}`);
    only(named, ...settings);
  }
  // Wrangler owns inheritance, including the bindings omitted from e2e.
  return unstable_readConfig(
    { config, ...(env ? { env } : {}) },
    { useRedirectIfAvailable: false, hideWarnings: true },
  );
}

function textBindings(vars: Unstable_Config["vars"]) {
  const env: NonNullable<WorkerConfig["env"]> = {};
  for (const [key, value] of Object.entries(vars)) {
    if (typeof value !== "string") throw new Error(`Expected a text variable: ${key}`);
    env[key] = { type: "text", value };
  }
  return env;
}

function bindings(c: Unstable_Config, vars: Unstable_Config["vars"]) {
  const env = textBindings(vars);
  for (const db of c.d1_databases) {
    only(db, "binding", "database_name", "database_id", "migrations_dir");
    if (!db.database_name || !db.database_id) throw new Error("Missing D1 name or ID");
    env[db.binding] = { type: "d1", name: db.database_name, id: db.database_id };
  }
  for (const bucket of c.r2_buckets) {
    only(bucket, "binding", "bucket_name");
    if (!bucket.bucket_name) throw new Error("Missing R2 bucket name");
    env[bucket.binding] = { type: "r2", name: bucket.bucket_name };
  }
  for (const producer of c.queues.producers ?? []) {
    only(producer, "binding", "queue");
    if (!producer.queue) throw new Error("Missing queue name");
    env[producer.binding] = { type: "queue", name: producer.queue };
  }
  for (const rate of c.ratelimits) {
    only(rate, "name", "namespace_id", "simple");
    env[rate.name] = { type: "rate-limit", namespace: rate.namespace_id, simple: rate.simple };
  }
  return env;
}

function triggers(c: Unstable_Config) {
  only(c.triggers, "crons");
  only(c.queues, "producers", "consumers");
  const result: NonNullable<WorkerConfig["triggers"]> = [];
  for (const schedule of c.triggers.crons ?? []) result.push({ type: "scheduled", schedule });
  for (const q of c.queues.consumers ?? []) {
    only(q, "queue", "max_batch_size", "max_batch_timeout", "max_retries");
    result.push({
      type: "queue",
      name: q.queue,
      maxBatchSize: q.max_batch_size,
      maxBatchTimeout: q.max_batch_timeout,
      maxRetries: q.max_retries,
    });
  }
  return result;
}

function observability({ observability: o }: Unstable_Config) {
  only(o, "enabled", "logs", "traces");
  only(o?.logs, "enabled");
  only(o?.traces, "enabled", "head_sampling_rate");
  if (!o?.traces) return o;
  const { head_sampling_rate, ...traces } = o.traces;
  return { ...o, traces: { ...traces, headSamplingRate: head_sampling_rate } };
}

export function webBuild() {
  const c = readWeb();
  if (!c.name || !c.main || !c.compatibility_date) throw new Error("Incomplete web Worker");
  const vars = { ...c.vars, ...stubVars() };
  const domains = c.routes?.map((route) => {
    if (typeof route === "string" || !("custom_domain" in route) || !route.custom_domain)
      throw new Error("Expected a custom domain");
    only(route, "pattern", "custom_domain");
    return route.pattern;
  });
  const worker: WorkerConfig = {
    name: c.name,
    entrypoint: c.main,
    compatibilityDate: c.compatibility_date,
    compatibilityFlags: c.compatibility_flags,
    env: bindings(c, vars),
    triggers: triggers(c),
    observability: observability(c),
    domains,
  };
  const deploy = {
    name: c.name,
    compatibility_date: c.compatibility_date,
    compatibility_flags: c.compatibility_flags,
    d1_databases: c.d1_databases,
    r2_buckets: c.r2_buckets,
    queues: c.queues,
    ratelimits: c.ratelimits,
    vars,
    routes: c.routes,
    observability: c.observability,
    triggers: c.triggers,
    upload_source_maps: c.upload_source_maps,
  };
  return { worker, deploy };
}

export default function cloudflareConfig(): CloudflareConfig {
  return { worker: webBuild().worker };
}
