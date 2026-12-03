import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq, sql, type SQL } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { builds } from "#/db/schema";
import { recomputeVerdicts } from "#/db/verdict";
import { type Ctx, context, sha, upload } from "#/diff/test-builds";
import { shot } from "#/diff/test-shots";
import {
  type Pace,
  USAGE,
  d1HttpDb,
  errorText,
  parseArgs,
  remoteDatabaseId,
} from "./recompute-verdicts";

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

describe("remoteDatabaseId", () => {
  const ID = "11111111-2222-3333-4444-555555555555";
  const production = {
    name: "pixelslash-web-production",
    compatibility_date: "2025-09-02",
    d1_databases: [
      { binding: "DB", database_name: "pixelslash", database_id: ID, migrations_dir: "drizzle" },
    ],
  };

  test("is the production D1's id", () => {
    expect(remoteDatabaseId(production)).toBe(ID);
  });

  test("refuses the placeholder id, a missing one and another database", () => {
    const withDb = (db: Record<string, unknown>) => ({ ...production, d1_databases: [db] });
    const db = production.d1_databases[0];
    expect(() =>
      remoteDatabaseId(withDb({ ...db, database_id: "00000000-0000-0000-0000-000000000000" })),
    ).toThrow(/placeholder/);
    expect(() => remoteDatabaseId(withDb({ binding: "DB", database_name: "pixelslash" }))).toThrow(
      /placeholder/,
    );
    expect(() => remoteDatabaseId(withDb({ ...db, database_name: "other" }))).toThrow(/not named/);
    expect(() => remoteDatabaseId({ ...production, d1_databases: [] })).toThrow(/no D1 binding/);
  });

  test("reads the real env.production", async () => {
    const { unstable_readConfig } = await import("wrangler");
    const id = remoteDatabaseId(
      unstable_readConfig({
        config: join(import.meta.dirname, "../wrangler.jsonc"),
        env: "production",
      }),
    );
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

const ACCOUNT = "acct123";
const DATABASE = "11111111-2222-3333-4444-555555555555";
const TOKEN = "secret-token-value";

/** Drizzle's `?` placeholders and their values, back into one `SQL` the seeded store runs. */
function bound(query: string, params: unknown[]): SQL {
  const parts = query.split("?");
  if (parts.length !== params.length + 1) throw new Error("placeholders and params disagree");
  return sql.join(
    parts.flatMap((part, i) =>
      i < params.length ? [sql.raw(part), sql`${params[i]}`] : [sql.raw(part)],
    ),
  );
}

type Call = { url: string; init: RequestInit };
type Statement = { sql: string; params: unknown[] };

/** The `{ sql, params }` a request sent; throws on anything else. */
function statementOf(init: RequestInit | undefined): Statement {
  const parsed: unknown = JSON.parse(typeof init?.body === "string" ? init.body : "null");
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("sql" in parsed) ||
    typeof parsed.sql !== "string" ||
    !("params" in parsed) ||
    !Array.isArray(parsed.params) ||
    Object.keys(parsed).length !== 2
  )
    throw new Error("the request body is not { sql, params }");
  return { sql: parsed.sql, params: parsed.params };
}

/**
 * A fake `/raw` over the seeded in-memory store (the real migrations). The answer mirrors the
 * documented shape (https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/raw/):
 * `{ success, errors, messages, result: [{ results: { columns, rows }, success, meta }] }`, rows as arrays.
 */
function fakeRaw(ctx: Ctx) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const { sql: query, params } = statementOf(init);
    const rows = await ctx.db.values(bound(query, params));
    return Response.json({
      success: true,
      errors: [],
      messages: [],
      result: [{ results: { columns: [], rows }, success: true, meta: {} }],
    });
  };
  return { calls, fetch };
}

const white = shot();

/** Main, then a branch build with a new shot nobody has decided, stored `passed` as the old rule left it. */
async function passedUnderOldRule() {
  const ctx = await context();
  await upload(ctx, { branch: "main", commit: sha(1), shots: [{ png: white }] });
  const branch = await upload(ctx, {
    branch: "feat",
    commit: sha(2),
    mergeBase: sha(1),
    shots: [{ png: white }, { png: white, name: "added" }],
  });
  await ctx.db.update(builds).set({ status: "passed" }).where(eq(builds.id, branch.id));
  return { ctx, branch };
}

async function statusOf(ctx: Ctx, id: string) {
  const [row] = await ctx.db
    .select({ status: builds.status })
    .from(builds)
    .where(eq(builds.id, id));
  return row?.status;
}

const open = (fetch: (url: string, init: RequestInit) => Promise<Response>, pace?: Pace) =>
  d1HttpDb({
    accountId: ACCOUNT,
    token: TOKEN,
    databaseId: DATABASE,
    fetch,
    ...(pace ? { pace } : {}),
  });

const refuse = async () =>
  Response.json(
    { success: false, errors: [{ code: 10000, message: "Authentication error" }], result: null },
    { status: 403 },
  );

const notJson = async () => new Response("bad gateway", { status: 502 });

const noRows = async () =>
  Response.json({ success: true, result: [{ results: { columns: [], rows: [] } }] });

/** Drizzle wraps what the callback throws; the API's message is its cause. */
const causeOf = async (run: Promise<unknown>) =>
  run.then(
    () => "",
    (error: unknown) =>
      error instanceof Error && error.cause instanceof Error ? error.cause.message : String(error),
  );

/** Rows as objects, the `/query` shape, where `/raw` gives arrays. */
const objects = async () =>
  Response.json({
    success: true,
    result: [{ results: { columns: ["id"], rows: [{ id: "b" }] } }],
  });

describe("d1HttpDb", () => {
  test("lists what the store lists directly, and a dry run writes nothing", async () => {
    const { ctx, branch } = await passedUnderOldRule();
    const raw = fakeRaw(ctx);
    const { db, requests } = open(raw.fetch);
    const expected = [{ buildId: branch.id, from: "passed", to: "changes" }];
    expect(await recomputeVerdicts(db, { apply: false })).toEqual(expected);
    expect(await recomputeVerdicts(ctx.db, { apply: false })).toEqual(expected);
    expect(await statusOf(ctx, branch.id)).toBe("passed");
    // One read of the finished builds (main and feat), then one per build for its verdict.
    expect(requests()).toBe(3);
    expect(raw.calls).toHaveLength(3);
    const [call] = raw.calls;
    expect(call?.url).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database/${DATABASE}/raw`,
    );
    expect(call?.init.method).toBe("POST");
    expect(new Headers(call?.init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(statementOf(call?.init).sql).toMatch(/^select /);
  });

  test("applied, it writes, and a second run lists nothing", async () => {
    const { ctx, branch } = await passedUnderOldRule();
    const { db } = open(fakeRaw(ctx).fetch);
    expect(await recomputeVerdicts(db, { apply: true })).toHaveLength(1);
    expect(await statusOf(ctx, branch.id)).toBe("changes");
    expect(await recomputeVerdicts(db, { apply: false })).toEqual([]);
  });

  test("an API error throws Cloudflare's message, never the token", async () => {
    const { db } = open(refuse);
    const message = await causeOf(recomputeVerdicts(db, { apply: false }));
    expect(message).toMatch(/HTTP 403.*Authentication error/);
    expect(message).not.toContain(TOKEN);
    expect(await causeOf(recomputeVerdicts(open(notJson).db, { apply: false }))).toMatch(
      /HTTP 502/,
    );
    const printed = await recomputeVerdicts(db, { apply: false }).then(() => "", errorText);
    expect(printed).toMatch(/^Failed query[^]*\nthe D1 HTTP API refused the query \(HTTP 403\)/);
  });

  test("rows that are not arrays (the /query shape) throw rather than read as none", async () => {
    expect(await causeOf(open(objects).db.select().from(builds))).toMatch(/not an array/);
  });

  test("batch throws instead of faking a transaction", async () => {
    const { db } = open(async () => Response.json({}));
    await expect(db.batch([db.select().from(builds)])).rejects.toThrow(
      "batch is not supported over the D1 HTTP API",
    );
  });

  test("past the limit in a window it waits for the window to roll", async () => {
    let clock = 0;
    const slept: number[] = [];
    const pace: Pace = {
      limit: 2,
      windowMs: 1000,
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms);
        clock += ms;
      },
    };
    const { db, requests } = open(noRows, pace);
    await db.select().from(builds);
    clock = 100;
    await db.select().from(builds);
    expect(slept).toEqual([]);
    await db.select().from(builds);
    expect(slept).toEqual([900]);
    expect(requests()).toBe(3);
  });
});

/** The command lines in the README's bash blocks under "Recomputing stored verdicts". */
function readmeCommands(): string[] {
  const readme = readFileSync(join(import.meta.dirname, "../README.md"), "utf8");
  const section = readme.split("### Recomputing stored verdicts")[1]?.split("\n### ")[0] ?? "";
  return section
    .split("```bash")
    .slice(1)
    .flatMap((block) => (block.split("```")[0] ?? "").split("\n"));
}

describe("the remote seam", () => {
  const source = readFileSync(join(import.meta.dirname, "recompute-verdicts.ts"), "utf8");

  test("uses no wrangler remote bindings, which refuse to run under Bun", () => {
    expect(source).not.toMatch(/getPlatformProxy|remoteBindings/);
  });

  test("the README's --remote commands run the script the way USAGE does", () => {
    const runner = USAGE.replace(/^usage: /, "").split(" [")[0];
    expect(runner).toBe("bun deploy/recompute-verdicts.ts");
    const remote = readmeCommands().filter((line) => line.includes("--remote"));
    expect(remote.length).toBeGreaterThan(0);
    for (const line of remote) expect(line.startsWith(`${runner} `)).toBe(true);
  });
});
