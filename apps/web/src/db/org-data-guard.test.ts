import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, test } from "vitest";
import { testDb } from "#/test/store";
import { orgDataMap } from "./org-data-kit";

/**
 * Every piece of customer data is deletable per org by design (AGENTS.md, "Repo invariants"). Two
 * guards enforce it, so a new table or a new blob cannot quietly fall outside an org's purge:
 *
 * - Tables: each one reaches `orgs` through ON DELETE CASCADE foreign keys on NOT NULL columns,
 *   read from the migrated schema, or is in `NOT_ORG_DATA` with the reason it is not an org's.
 * - Blobs: only `src/storage/blobs.ts` writes or deletes on a raw store, and every other write goes
 *   through `orgBlobs` (under `orgs/<id>/`) or, on a raw store, takes its key from a helper in
 *   `RAW_KEY_HELPERS`, whose prefix is outside every org's.
 */

const RULE =
  "Every piece of customer data is deletable per org (AGENTS.md, Repo invariants): hang the table off orgs by an ON DELETE CASCADE chain, or add it to NOT_ORG_DATA with the reason it is not an org's.";

/** Tables that hold no org's data, each with why. A table here is never purged with an org. */
const NOT_ORG_DATA: Record<string, string> = {
  users: "a person, who may belong to many orgs; deleting a person's account is its own path",
  sessions: "a person's sign-in; goes with its user (ON DELETE CASCADE to users)",
  user_tokens: "a person's API tokens; go with their user (ON DELETE CASCADE to users)",
  d1_migrations:
    "wrangler's record of the migrations applied; exists only where wrangler applied them, not in the test database",
};

/** Tables in `NOT_ORG_DATA` that need not exist in the test database. */
const ONLY_UNDER_WRANGLER = new Set(["d1_migrations"]);

/** The allowlisted tables the schema lacks, but those only wrangler makes. */
function absent(listed: string[], tables: string[]) {
  return listed.filter((t) => !tables.includes(t)).filter((t) => !ONLY_UNDER_WRANGLER.has(t));
}

/** The tables of `db` that are org data by neither rule. */
async function uncovered(db: Parameters<typeof orgDataMap>[0]) {
  const map = await orgDataMap(db);
  const reached = new Set(map.reached.map((t) => t.name));
  return map.tables.filter((t) => !reached.has(t) && !(t in NOT_ORG_DATA));
}

describe("every table is purged with its org, or says why it is not org data", () => {
  test("no table of the migrated schema is outside both", async () => {
    // The rule rides in the compared value, so a failure prints it beside the tables.
    expect({ rule: RULE, uncovered: await uncovered(testDb()) }).toEqual({
      rule: RULE,
      uncovered: [],
    });
  });

  test("the allowlist names only tables that exist and that no org's delete reaches", async () => {
    const map = await orgDataMap(testDb());
    const reached = new Set(map.reached.map((t) => t.name));
    const listed = Object.keys(NOT_ORG_DATA);
    expect(listed.filter((t) => reached.has(t))).toEqual([]);
    expect(absent(listed, map.tables)).toEqual([]);
  });

  test("a table with an org id and no cascade is caught", async () => {
    const db = testDb();
    await db.run("CREATE TABLE scratch (org_id text REFERENCES orgs(id), note text)");
    await db.run(
      "CREATE TABLE scratch_nullable (org_id text REFERENCES orgs(id) ON DELETE CASCADE)",
    );
    expect(await uncovered(db)).toEqual(["scratch", "scratch_nullable"]);
  });
});

/** `apps/web/src`. */
const SRC = join(import.meta.dirname, "..");

/** The only file that may call a bucket's or a raw store's put and delete. */
const STORE_SEAM = "storage/blobs.ts";

/** The only file that may name the R2 binding. */
const BINDING_SEAM = "server/env.ts";

/**
 * Helpers that make a key for a raw store, outside every org's `orgs/<id>/`, by the prefix their
 * definition must start with. Such a blob is the operator's, never a customer's.
 */
const RAW_KEY_HELPERS: Record<string, string> = { sizeAlertKey: "ops/" };

/** A receiver that is a raw store or the bucket: `store`, `ctx.store`, `sweepStore`, `bucket`, `env.BLOBS`. */
const RAW_RECEIVER = /(?:^|\.)(?:\w*[sS]tore|\w*[bB]ucket|BLOBS)$/;

/** `receiver.put(`, `.delete(` or `.deleteMany(`, with the first argument's leading identifier. */
const WRITE_CALL =
  /([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*)(?:\(\))?\??\.(put|delete|deleteMany)\(\s*([A-Za-z_$][\w$]*\()?/g;

/** Whether a raw-store write whose key starts with a call of `helper` makes an operator's key. */
function operatorKey(helper: string | undefined, source: string) {
  const prefix = helper === undefined ? undefined : RAW_KEY_HELPERS[helper];
  if (helper === undefined || prefix === undefined) return false;
  return new RegExp(`const ${helper} = \\([^)]*\\)(?:: \\w+)? => \`${prefix}`).test(source);
}

/** The writes and deletes on a raw store in one file that no rule allows. */
function strayIn(path: string, source: string): string[] {
  const lines = source.split("\n");
  return [...source.matchAll(WRITE_CALL)]
    .filter(([, receiver = ""]) => RAW_RECEIVER.test(receiver.replaceAll("?", "")))
    .filter(([, , , arg]) => !operatorKey(arg?.slice(0, -1), source))
    .map((found) => {
      const line = source.slice(0, found.index).split("\n").length;
      return `${path}:${line}: ${found[2]} on a raw store: ${lines[line - 1]?.trim()}`;
    });
}

/** Each blob write in `files` (path to source) that no rule allows. */
export function strayBlobWrites(files: Record<string, string>): string[] {
  return Object.entries(files).flatMap(([path, source]) => {
    const binding =
      path !== BINDING_SEAM && /\bBLOBS\b/.test(source)
        ? [`${path}: names the R2 binding (only ${BINDING_SEAM} may)`]
        : [];
    return binding.concat(path === STORE_SEAM ? [] : strayIn(path, source));
  });
}

/** Every source file under `src` but the tests, by its path from `src`. */
function sources(): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name))
        files[relative(SRC, path)] = readFileSync(path, "utf8");
    }
  };
  walk(SRC);
  return files;
}

describe("every blob is under its org's prefix, or under an operator's prefix", () => {
  const BLOB_RULE =
    "A blob lives under orgs/<id>/ (write it through orgBlobs) so the org's purge takes it (AGENTS.md, Repo invariants). Only src/storage/blobs.ts touches a raw store; an operator's key comes from a helper in RAW_KEY_HELPERS.";

  test("no source writes or deletes on a raw store but through the helpers", () => {
    expect({ rule: BLOB_RULE, stray: strayBlobWrites(sources()) }).toEqual({
      rule: BLOB_RULE,
      stray: [],
    });
  });

  test("the scan sees the store's writes, so a pass means something", () => {
    const files = sources();
    expect(files[STORE_SEAM]).toMatch(/bucket\.put\(/);
    expect(files["server.ts"]).toMatch(/store\.put\(sizeAlertKey\(/);
  });

  test("a put or a delete on a raw store with any other key is caught", () => {
    const scratch = {
      "scratch.ts": [
        "const sizeAlertKey = (day: string) => `ops/size-alert/${day}`;",
        "await store.put(sizeAlertKey(day), body, 'text/plain');",
        "await store.put(`exports/${orgId}.zip`, body, 'application/zip');",
        "await ctx.store.delete(key);",
        "await sweepStore().deleteMany(keys);",
        "await env.BLOBS.put('x', body);",
        "await orgBlobs(ctx.store, orgId).put(key, body, 'image/png');",
        "await db.delete(builds);",
      ].join("\n"),
    };
    expect(strayBlobWrites(scratch)).toEqual([
      "scratch.ts: names the R2 binding (only server/env.ts may)",
      "scratch.ts:3: put on a raw store: await store.put(`exports/${orgId}.zip`, body, 'application/zip');",
      "scratch.ts:4: delete on a raw store: await ctx.store.delete(key);",
      "scratch.ts:5: deleteMany on a raw store: await sweepStore().deleteMany(keys);",
      "scratch.ts:6: put on a raw store: await env.BLOBS.put('x', body);",
    ]);
  });
});
