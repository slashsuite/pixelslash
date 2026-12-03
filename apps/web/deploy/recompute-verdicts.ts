/**
 * Recompute every finished build's stored verdict under today's rule (PS-430): it lists each build whose
 * stored verdict differs (id, from, to), and writes only when told to with `--apply`. A dry run is the
 * default. Running it twice changes nothing the second time.
 *
 * Two databases. By default the D1 state Miniflare keeps on disk, for a self-host (`--persist-to` is as in
 * `retention.ts`). With `--remote`, the hosted D1 that `env.production` in `wrangler.jsonc` names, through
 * wrangler's remote bindings: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` come from the environment,
 * and `--apply` there also needs `--confirm <database_name>`.
 *
 *   bun deploy/recompute-verdicts.ts                                     # list what would change
 *   bun deploy/recompute-verdicts.ts --apply                             # write it
 *   bun deploy/recompute-verdicts.ts --remote                            # list, on the hosted D1
 *   bun deploy/recompute-verdicts.ts --remote --apply --confirm pixelslash
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/d1";
import type { Db } from "../src/db/db.ts";
import { recomputeVerdicts } from "../src/db/verdict.ts";
import { openState, stateDir } from "./retention.ts";

/** The hosted D1's `database_name`: what `--confirm` must say before `--remote --apply` writes. */
const PRODUCTION_DATABASE = "pixelslash";

export type Args =
  | { apply: boolean; remote: false; persistTo: string }
  | { apply: boolean; remote: true; persistTo?: undefined };

const USAGE =
  "usage: bun deploy/recompute-verdicts.ts [--persist-to DIR | --remote [--confirm NAME]] [--dry-run | --apply]";

const CREDENTIALS = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"];

type Flags = {
  apply: boolean;
  dryRun: boolean;
  remote: boolean;
  persistTo?: string;
  confirm?: string;
};

/** The flags as typed; throws on one it does not know or a value that is missing. */
function readFlags(argv: string[]): Flags {
  const flags: Flags = { apply: false, dryRun: false, remote: false };
  const switches: Record<string, "apply" | "dryRun" | "remote"> = {
    "--apply": "apply",
    "--dry-run": "dryRun",
    "--remote": "remote",
  };
  const values: Record<string, "persistTo" | "confirm"> = {
    "--persist-to": "persistTo",
    "--confirm": "confirm",
  };
  const rest = [...argv];
  for (let arg = rest.shift(); arg !== undefined; arg = rest.shift()) {
    const name = switches[arg];
    const key = values[arg];
    if (name) flags[name] = true;
    else if (key) {
      const value = rest.shift();
      if (value === undefined) throw new Error(`${arg} needs a value\n${USAGE}`);
      flags[key] = value;
    } else throw new Error(`unknown argument ${arg}\n${USAGE}`);
  }
  return flags;
}

/** The checks `--remote` adds: no state directory, both credentials set, and the confirm on a write. */
function checkRemote(flags: Flags, env: Record<string, string | undefined>): void {
  if (flags.persistTo !== undefined)
    throw new Error(
      `--remote reads the hosted D1, not a state directory: drop --persist-to\n${USAGE}`,
    );
  const missing = CREDENTIALS.find((name) => !env[name]);
  if (missing) throw new Error(`--remote needs ${missing} in the environment`);
  if (!flags.apply && flags.confirm !== undefined)
    throw new Error(`--confirm goes with --apply: without it --remote only lists\n${USAGE}`);
  if (flags.apply && flags.confirm !== PRODUCTION_DATABASE)
    throw new Error(
      `--remote --apply writes to the hosted D1: add --confirm ${PRODUCTION_DATABASE} to say so`,
    );
}

/** The command line and environment as options; throws a message for anything it cannot take. */
export function parseArgs(argv: string[], env: Record<string, string | undefined>): Args {
  const flags = readFlags(argv);
  const { apply } = flags;
  if (apply && flags.dryRun) throw new Error("--apply and --dry-run contradict each other");
  if (flags.remote) {
    checkRemote(flags, env);
    return { apply, remote: true };
  }
  if (flags.confirm !== undefined) throw new Error(`--confirm goes with --remote\n${USAGE}`);
  return { apply, remote: false, persistTo: stateDir(flags.persistTo, env["PIXELSLASH_DATA_DIR"]) };
}

/** The wrangler config the remote proxy is started from: the one D1 binding, proxied, and nothing else. */
type RemoteConfig = {
  name: string;
  compatibility_date: string;
  d1_databases: [{ binding: "DB"; database_name: string; database_id: string; remote: true }];
};

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;

/**
 * From `env.production` as wrangler reads it, the config that reaches its D1 and only that: no R2, no
 * queue, no route. `wrangler.jsonc` itself is not given `remote: true`, which would also send
 * `CLOUDFLARE_ENV=production vite dev` to the live database. Throws when the binding, its id or its
 * name is not the hosted one.
 */
export function remoteConfig(production: unknown): RemoteConfig {
  if (!isRecord(production)) throw new Error("env.production did not read as a config");
  const { compatibility_date: date, d1_databases: databases } = production;
  const list: unknown[] = Array.isArray(databases) ? databases : [];
  const db = list.find((d) => isRecord(d) && d["binding"] === "DB");
  if (!isRecord(db)) throw new Error("env.production has no D1 binding DB");
  const id = db["database_id"];
  if (typeof id !== "string" || id === "" || /^[0-]+$/.test(id))
    throw new Error("env.production's D1 has no real database_id (missing or the placeholder)");
  if (db["database_name"] !== PRODUCTION_DATABASE)
    throw new Error(`env.production's D1 is not named ${PRODUCTION_DATABASE}`);
  if (typeof date !== "string") throw new Error("env.production has no compatibility_date");
  return {
    name: "pixelslash-recompute-verdicts",
    compatibility_date: date,
    d1_databases: [
      { binding: "DB", database_name: PRODUCTION_DATABASE, database_id: id, remote: true },
    ],
  };
}

type Opened = { db: Db; close: () => Promise<void> };

async function openLocal(persistTo: string): Promise<Opened> {
  const mf = openState(persistTo);
  return {
    db: drizzle(await mf.getD1Database("DB")),
    close: () => mf.dispose(),
  };
}

async function openRemote(): Promise<Opened> {
  const { getPlatformProxy, unstable_readConfig } = await import("wrangler");
  const config = remoteConfig(
    unstable_readConfig({
      config: join(import.meta.dirname, "../wrangler.jsonc"),
      env: "production",
    }),
  );
  const dir = mkdtempSync(join(tmpdir(), "pixelslash-recompute-"));
  try {
    const configPath = join(dir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify(config));
    const proxy = await getPlatformProxy<{ DB: Parameters<typeof drizzle>[0] }>({
      configPath,
      persist: false,
      remoteBindings: true,
    });
    return {
      db: drizzle(proxy.env.DB),
      close: async () => {
        try {
          await proxy.dispose();
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

async function main(args: Args): Promise<void> {
  const label = args.remote ? `${PRODUCTION_DATABASE} (remote)` : `${args.persistTo} (local)`;
  process.stdout.write(`database: ${label}\n`);
  const opened = args.remote ? await openRemote() : await openLocal(args.persistTo);
  try {
    const stale = await recomputeVerdicts(opened.db, args);
    for (const { buildId, from, to } of stale)
      process.stdout.write(`${buildId}  ${from} -> ${to}\n`);
    const verb = args.apply ? "recomputed" : "would recompute";
    process.stdout.write(`${verb} ${stale.length} build verdicts\n`);
    if (!args.apply && stale.length) process.stdout.write("nothing written: pass --apply\n");
  } finally {
    await opened.close();
  }
}

if (import.meta.main) {
  try {
    await main(parseArgs(process.argv.slice(2), process.env));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
}
