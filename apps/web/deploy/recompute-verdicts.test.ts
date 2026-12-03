import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parseArgs, remoteConfig } from "./recompute-verdicts";

test("it is a dry run unless --apply is passed", () => {
  expect(parseArgs([], {}).apply).toBe(false);
  expect(parseArgs(["--dry-run"], {}).apply).toBe(false);
  expect(parseArgs(["--apply"], {}).apply).toBe(true);
  expect(() => parseArgs(["--apply", "--dry-run"], {})).toThrow(/contradict/);
  expect(() => parseArgs(["--write"], {})).toThrow(/unknown argument/);
});

test("the state directory comes from the flag, then the data dir", () => {
  expect(parseArgs([], { PIXELSLASH_DATA_DIR: "/data" }).persistTo).toBe(join("/data", "state/v3"));
  expect(parseArgs(["--persist-to", "/x/y"], {}).persistTo).toBe("/x/y");
  expect(() => parseArgs(["--persist-to"], {})).toThrow(/needs a value/);
});

const CREDS = { CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" };

test("--remote reads the hosted D1, a dry run by default", () => {
  expect(parseArgs(["--remote"], CREDS)).toEqual({ apply: false, remote: true });
  expect(parseArgs([], {}).remote).toBe(false);
});

test("--remote takes no state directory", () => {
  expect(() => parseArgs(["--remote", "--persist-to", "/x"], CREDS)).toThrow(/drop --persist-to/);
});

test("--remote needs both credentials in the environment, and never prints one", () => {
  expect(() => parseArgs(["--remote"], { CLOUDFLARE_ACCOUNT_ID: "a" })).toThrow(
    "--remote needs CLOUDFLARE_API_TOKEN in the environment",
  );
  expect(() => parseArgs(["--remote"], { CLOUDFLARE_API_TOKEN: "secret-value" })).toThrow(
    "--remote needs CLOUDFLARE_ACCOUNT_ID in the environment",
  );
  expect(() => parseArgs(["--remote"], { CLOUDFLARE_API_TOKEN: "secret-value" })).not.toThrow(
    /secret-value/,
  );
});

test("--remote --apply writes only with --confirm pixelslash", () => {
  expect(() => parseArgs(["--remote", "--apply"], CREDS)).toThrow(/--confirm pixelslash/);
  expect(() => parseArgs(["--remote", "--apply", "--confirm", "other"], CREDS)).toThrow(
    /--confirm pixelslash/,
  );
  expect(() => parseArgs(["--remote", "--apply", "--confirm"], CREDS)).toThrow(/needs a value/);
  expect(parseArgs(["--remote", "--apply", "--confirm", "pixelslash"], CREDS)).toEqual({
    apply: true,
    remote: true,
  });
  expect(() => parseArgs(["--confirm", "pixelslash"], {})).toThrow(/goes with --remote/);
  expect(() => parseArgs(["--remote", "--confirm", "pixelslash"], CREDS)).toThrow(
    /goes with --apply/,
  );
});

describe("remoteConfig", () => {
  const ID = "11111111-2222-3333-4444-555555555555";
  const production = {
    name: "pixelslash-web-production",
    compatibility_date: "2025-09-02",
    routes: [{ pattern: "pixelslash.dev", custom_domain: true }],
    d1_databases: [
      { binding: "DB", database_name: "pixelslash", database_id: ID, migrations_dir: "drizzle" },
    ],
    r2_buckets: [{ binding: "BLOBS", bucket_name: "pixelslash-blobs" }],
  };

  test("keeps only the one D1 binding, proxied to the production id", () => {
    expect(remoteConfig(production)).toEqual({
      name: "pixelslash-recompute-verdicts",
      compatibility_date: "2025-09-02",
      d1_databases: [{ binding: "DB", database_name: "pixelslash", database_id: ID, remote: true }],
    });
  });

  test("refuses the placeholder id, a missing one and another database", () => {
    const withDb = (db: Record<string, unknown>) => ({ ...production, d1_databases: [db] });
    const db = production.d1_databases[0];
    expect(() =>
      remoteConfig(withDb({ ...db, database_id: "00000000-0000-0000-0000-000000000000" })),
    ).toThrow(/placeholder/);
    expect(() => remoteConfig(withDb({ binding: "DB", database_name: "pixelslash" }))).toThrow(
      /placeholder/,
    );
    expect(() => remoteConfig(withDb({ ...db, database_name: "other" }))).toThrow(/not named/);
    expect(() => remoteConfig({ ...production, d1_databases: [] })).toThrow(/no D1 binding/);
  });

  test("reads the real env.production", async () => {
    const { unstable_readConfig } = await import("wrangler");
    const config = remoteConfig(
      unstable_readConfig({
        config: join(import.meta.dirname, "../wrangler.jsonc"),
        env: "production",
      }),
    );
    expect(config.d1_databases).toHaveLength(1);
    expect(config.d1_databases[0]).toMatchObject({
      binding: "DB",
      database_name: "pixelslash",
      remote: true,
    });
  });
});
