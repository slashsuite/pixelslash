import { fileURLToPath } from "node:url";
import { unstable_readConfig } from "wrangler";
import { describe, expect, test } from "vitest";
import { githubStubRefusal } from "./stub-guard";

/** `env.production` in `wrangler.jsonc` (PS-277): pixelslash.dev, and nothing else's config. */

const CONFIG = fileURLToPath(new URL("../../wrangler.jsonc", import.meta.url));

/**
 * The parts of a resolved config these tests read. wrangler's own `Config` type names a package it
 * does not ship, so it does not resolve here: the value is read as `unknown` and checked.
 */
type Entry = Record<string, unknown>;
type ReadConfig = {
  name: unknown;
  d1_databases: Entry[];
  r2_buckets: Entry[];
  queues: { producers?: Entry[] };
  routes: unknown;
  observability: unknown;
  vars: Entry;
};

const isEntry = (x: unknown): x is Entry => typeof x === "object" && x !== null;
const isEntries = (x: unknown): x is Entry[] => Array.isArray(x) && x.every(isEntry);

function isReadConfig(x: unknown): x is ReadConfig {
  return (
    isEntry(x) &&
    isEntries(x["d1_databases"]) &&
    isEntries(x["r2_buckets"]) &&
    isEntry(x["queues"]) &&
    (x["queues"]["producers"] === undefined || isEntries(x["queues"]["producers"])) &&
    isEntry(x["vars"])
  );
}

function read(env?: string): ReadConfig {
  const config: unknown = unstable_readConfig(
    env === undefined ? { config: CONFIG } : { config: CONFIG, env },
  );
  if (!isReadConfig(config))
    throw new Error(`wrangler.jsonc (${env ?? "top"}) did not read as a config`);
  return config;
}

const SECRETS = [
  "IMAGE_SIGNING_SECRET",
  "MODEL_KEY_SECRET",
  "SENTRY_DSN",
  "GITHUB_CLIENT_SECRET",
  "GOOGLE_CLIENT_SECRET",
  "GITHUB_APP_PRIVATE_KEY",
];

describe("env.production", () => {
  const prod = read("production");

  test("targets the real D1, the bucket and the queue, on the one custom domain only", () => {
    expect(prod.name).toBe("pixelslash-web-production");
    expect(prod.d1_databases[0]?.["database_id"]).toBe("d01057df-95e1-45ef-a54c-e2fd78c4e1cf");
    expect(prod.r2_buckets[0]?.["bucket_name"]).toBe("pixelslash-blobs");
    expect(prod.queues.producers?.[0]?.["queue"]).toBe("pixelslash-explain");
    expect(prod.routes).toEqual([{ pattern: "pixelslash.dev", custom_domain: true }]);
  });

  test("sets the production vars, and no var shadows a secret", () => {
    expect(prod.vars["GITHUB_CLIENT_ID"]).toBe("Ov23litkmu8AzbpJsKRu");
    expect(prod.vars["GOOGLE_CLIENT_ID"]).toBe(
      "154874965124-f14rub4dp41bq0bks3n53clg44kuffga.apps.googleusercontent.com",
    );
    expect(prod.vars["GITHUB_APP_ID"]).toBe("5528217");
    expect(prod.vars["PIXELSLASH_PUBLIC_URL"]).toBe("https://pixelslash.dev");
    expect(prod.vars["SENTRY_ENVIRONMENT"]).toBe("production");
    expect(prod.vars["DEFAULT_DIFF_LOCATION"]).toBe("ci");
    expect(prod.vars["PIXELSLASH_ALLOW_PRIVATE_MODEL_HOSTS"]).toBe("");
    for (const name of SECRETS) expect(prod.vars).not.toHaveProperty(name);
  });

  test("turns on Workers traces at full sampling and keeps Workers Logs on", () => {
    expect(prod.observability).toMatchObject({
      enabled: true,
      logs: { enabled: true },
      traces: { enabled: true, head_sampling_rate: 1 },
    });
  });

  test("passes the production build's stub guard", () => {
    const vars = Object.fromEntries(Object.entries(prod.vars).map(([k, v]) => [k, String(v)]));
    expect(githubStubRefusal("production", vars)).toBeNull();
  });

  test("leaves the unnamed config, which dev and the LAN build read, as it was", () => {
    const top = read();
    expect(top.d1_databases[0]?.["database_id"]).toBe("00000000-0000-0000-0000-000000000000");
    expect(top.name).toBe("pixelslash-web");
    expect(top.routes).toBeUndefined();
    expect(top.vars["PIXELSLASH_PUBLIC_URL"]).toBe("");
    expect(read("e2e").routes).toBeUndefined();
    expect(top.observability).toEqual({ enabled: true });
    expect(read("e2e").observability).toEqual({ enabled: true });
  });
});
