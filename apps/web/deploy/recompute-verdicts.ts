/**
 * Recompute every finished build's stored verdict under today's rule (PS-430): it lists each build whose
 * stored verdict differs (id, from, to), and writes only when told to with `--apply`. A dry run is the
 * default. Running it twice changes nothing the second time.
 *
 * Two databases. By default the D1 state Miniflare keeps on disk, for a self-host (`--persist-to` is as in
 * `retention.ts`). With `--remote`, the hosted D1 that `env.production` in `wrangler.jsonc` names, through
 * Cloudflare's D1 HTTP API (one `/raw` request per statement): `CLOUDFLARE_API_TOKEN` (with D1 edit) and
 * `CLOUDFLARE_ACCOUNT_ID` come from the environment, and `--apply` there also needs
 * `--confirm <database_name>`. Not wrangler's remote bindings: those refuse to run under Bun, whose
 * `fetch()` ignores the dispatcher Miniflare routes them through.
 *
 *   bun deploy/recompute-verdicts.ts                                     # list what would change
 *   bun deploy/recompute-verdicts.ts --apply                             # write it
 *   bun deploy/recompute-verdicts.ts --remote                            # list, on the hosted D1
 *   bun deploy/recompute-verdicts.ts --remote --apply --confirm pixelslash
 */
import { join } from "node:path";
import { drizzle } from "drizzle-orm/d1";
import { drizzle as drizzleProxy } from "drizzle-orm/sqlite-proxy";
import type { Db } from "../src/db/db.ts";
import { recomputeVerdicts } from "../src/db/verdict.ts";
import { openState, stateDir } from "./retention.ts";

/** The hosted D1's `database_name`: what `--confirm` must say before `--remote --apply` writes. */
const PRODUCTION_DATABASE = "pixelslash";

export type Args =
  | { apply: boolean; remote: false; persistTo: string }
  | { apply: boolean; remote: true; persistTo?: undefined };

export const USAGE =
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

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;

/**
 * From `env.production` as wrangler reads it, the id of the hosted D1 and only that. Throws when the
 * binding, its id or its name is not the hosted one.
 */
export function remoteDatabaseId(production: unknown): string {
  if (!isRecord(production)) throw new Error("env.production did not read as a config");
  const databases = production["d1_databases"];
  const list: unknown[] = Array.isArray(databases) ? databases : [];
  const db = list.find((d) => isRecord(d) && d["binding"] === "DB");
  if (!isRecord(db)) throw new Error("env.production has no D1 binding DB");
  const id = db["database_id"];
  if (typeof id !== "string" || id === "" || /^[0-]+$/.test(id))
    throw new Error("env.production's D1 has no real database_id (missing or the placeholder)");
  if (db["database_name"] !== PRODUCTION_DATABASE)
    throw new Error(`env.production's D1 is not named ${PRODUCTION_DATABASE}`);
  return id;
}

/** Cloudflare's API allows 1,200 requests per 5 minutes per user; pause before the 1,000th in a window. */
const WINDOW_MS = 5 * 60 * 1000;
const WINDOW_LIMIT = 1000;

export type Pace = {
  limit: number;
  windowMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
};

const DEFAULT_PACE: Pace = {
  limit: WINDOW_LIMIT,
  windowMs: WINDOW_MS,
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** One statement's answer from `/raw`: `result[0].results.rows`, each row an array in column order. */
function rowsOf(body: unknown): unknown[][] {
  const result: unknown[] = isRecord(body) && Array.isArray(body["result"]) ? body["result"] : [];
  const [first] = result;
  const results = isRecord(first) ? first["results"] : undefined;
  const rows = isRecord(results) ? results["rows"] : undefined;
  if (!Array.isArray(rows))
    throw new Error("the D1 HTTP API answered without result[0].results.rows");
  return rows.map((row: unknown): unknown[] => {
    if (!Array.isArray(row)) throw new Error("the D1 HTTP API answered a row that is not an array");
    return row.map((cell: unknown) => cell);
  });
}

/** Cloudflare's own error messages, or the status when the body has none. Never the token. */
function apiError(status: number, body: unknown): Error {
  const errors = isRecord(body) && Array.isArray(body["errors"]) ? body["errors"] : [];
  const messages = errors.map((e) => (isRecord(e) ? String(e["message"]) : "")).filter(Boolean);
  return new Error(
    `the D1 HTTP API refused the query (HTTP ${status})${messages.length ? `: ${messages.join("; ")}` : ""}`,
  );
}

/**
 * A `Db` over Cloudflare's D1 HTTP API: each statement is one `POST .../d1/database/<id>/raw` with
 * `{ sql, params }`, answered with `result[0].results.{columns,rows}`
 * (https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/raw/). The same
 * `sqlite-proxy` shape `testDb()` uses. There is no batch: the API's batch is not one transaction,
 * and `recomputeVerdicts` issues none, so asking for one throws rather than pretending.
 * `requests()` counts what was sent; past `pace.limit` in a window it waits for the window to roll.
 */
export function d1HttpDb(options: {
  accountId: string;
  token: string;
  databaseId: string;
  fetch?: FetchLike;
  pace?: Pace;
}): { db: Db; requests: () => number } {
  const { accountId, token, databaseId } = options;
  const send = options.fetch ?? ((url, init) => fetch(url, init));
  const pace = options.pace ?? DEFAULT_PACE;
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/raw`;
  const sent: number[] = [];
  let count = 0;
  const query = async (sql: string, params: unknown[]): Promise<unknown[][]> => {
    while (sent.length > 0 && (sent[0] ?? 0) <= pace.now() - pace.windowMs) sent.shift();
    if (sent.length >= pace.limit) {
      await pace.sleep((sent[0] ?? 0) + pace.windowMs - pace.now());
      sent.shift();
    }
    sent.push(pace.now());
    count += 1;
    const response = await send(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ sql, params }),
    });
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok || !isRecord(body) || body["success"] !== true)
      throw apiError(response.status, body);
    return rowsOf(body);
  };
  const db = drizzleProxy(
    async (sql, params, method) => {
      const rows = await query(sql, params);
      if (method === "run") return { rows: [] };
      return { rows: method === "get" ? (rows[0] ?? []) : rows };
    },
    async () => {
      throw new Error("batch is not supported over the D1 HTTP API");
    },
  );
  return { db, requests: () => count };
}

type Opened = { db: Db; close: () => Promise<void>; requests?: () => number };

async function openLocal(persistTo: string): Promise<Opened> {
  const mf = openState(persistTo);
  return {
    db: drizzle(await mf.getD1Database("DB")),
    close: () => mf.dispose(),
  };
}

/** `unstable_readConfig` only parses `wrangler.jsonc`; it starts no Miniflare, so it is safe under Bun. */
async function openRemote(env: Record<string, string | undefined>): Promise<Opened> {
  const { unstable_readConfig } = await import("wrangler");
  const databaseId = remoteDatabaseId(
    unstable_readConfig({
      config: join(import.meta.dirname, "../wrangler.jsonc"),
      env: "production",
    }),
  );
  const { db, requests } = d1HttpDb({
    accountId: env["CLOUDFLARE_ACCOUNT_ID"] ?? "",
    token: env["CLOUDFLARE_API_TOKEN"] ?? "",
    databaseId,
  });
  return { db, requests, close: async () => {} };
}

async function main(args: Args, env: Record<string, string | undefined>): Promise<void> {
  const label = args.remote ? `${PRODUCTION_DATABASE} (remote)` : `${args.persistTo} (local)`;
  process.stdout.write(`database: ${label}\n`);
  const opened = args.remote ? await openRemote(env) : await openLocal(args.persistTo);
  try {
    const stale = await recomputeVerdicts(opened.db, args);
    for (const { buildId, from, to } of stale)
      process.stdout.write(`${buildId}  ${from} -> ${to}\n`);
    const verb = args.apply ? "recomputed" : "would recompute";
    process.stdout.write(`${verb} ${stale.length} build verdicts\n`);
    if (!args.apply && stale.length) process.stdout.write("nothing written: pass --apply\n");
    if (opened.requests) process.stdout.write(`${opened.requests()} D1 HTTP API requests\n`);
  } finally {
    await opened.close();
  }
}

/** The message, then each cause's: Drizzle wraps what the D1 HTTP callback throws in "Failed query". */
export function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.cause === undefined ? error.message : `${error.message}\n${errorText(error.cause)}`;
}

if (import.meta.main) {
  try {
    await main(parseArgs(process.argv.slice(2), process.env), process.env);
  } catch (error) {
    process.stderr.write(`${errorText(error)}\n`);
    process.exit(2);
  }
}
