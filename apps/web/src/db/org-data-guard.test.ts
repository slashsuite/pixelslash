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
 * - Blobs: the bucket reaches the code only as a raw store, which only reads (`tsc` refuses a
 *   write on one; `src/storage/blobs-bypass.typetest.ts` pins that). Every write goes through a
 *   wrapper in `src/storage/blobs.ts`: `orgBlobs` and the sweeps under `orgs/<id>/`, and the one
 *   operator marker under `ops/`. The scan below keeps the bucket itself from being reached any
 *   other way: only a few files may name the binding or the functions that wrap it.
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

/** `apps/web`: the scan reads `src` and `deploy`, by path from here. */
const WEB = join(import.meta.dirname, "..", "..");

/**
 * Who may name what. `BLOBS` is the R2 binding; `r2BlobStore` and `r2SweepStore` turn a bucket
 * into a raw store. Anything else reaches the bucket through `server/env.ts` and its wrappers.
 */
const MAY_NAME: { name: string; pattern: RegExp; files: string[] }[] = [
  {
    name: "the R2 binding BLOBS",
    pattern: /\bBLOBS\b/,
    files: ["src/server/env.ts", "deploy/retention.ts"],
  },
  {
    name: "r2BlobStore or r2SweepStore",
    pattern: /\br2(?:Blob|Sweep)Store\b/,
    files: ["src/storage/blobs.ts", "src/server/env.ts", "deploy/retention.ts"],
  },
];

/** Each file in `files` (path to source) that names something only other files may. */
function strayNames(files: Record<string, string>): string[] {
  return Object.entries(files).flatMap(([path, source]) =>
    MAY_NAME.filter((rule) => !rule.files.includes(path) && rule.pattern.test(source)).map(
      (rule) => `${path}: names ${rule.name} (only ${rule.files.join(", ")} may)`,
    ),
  );
}

/** Every source file under `src` and `deploy` but the tests, by its path from `apps/web`. */
function sources(): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.[cm]?tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name))
        files[relative(WEB, path)] = readFileSync(path, "utf8");
    }
  };
  walk(join(WEB, "src"));
  walk(join(WEB, "deploy"));
  return files;
}

describe("the bucket is reached only through the blob wrappers", () => {
  const BLOB_RULE =
    "A blob lives under orgs/<id>/ (write it through orgBlobs) so the org's purge takes it (AGENTS.md, Repo invariants). The bucket reaches the code only as a raw store from server/env.ts.";

  test("no other source names the binding or the raw store's makers", () => {
    expect({ rule: BLOB_RULE, stray: strayNames(sources()) }).toEqual({
      rule: BLOB_RULE,
      stray: [],
    });
  });

  test("the scan reads both trees, so a pass means something", () => {
    const files = sources();
    expect(files["src/server/env.ts"]).toMatch(/\bBLOBS\b/);
    expect(files["deploy/retention.ts"]).toMatch(/\br2SweepStore\b/);
    expect(files["src/storage/blobs.ts"]).toMatch(/export function r2SweepStore/);
  });

  test("a file that names the binding or a maker is caught, wherever it is", () => {
    expect(
      strayNames({
        "src/api/export.ts": "const bucket = env.BLOBS;",
        "deploy/wipe.ts": "const store = r2SweepStore(bucket);",
        "src/server/env.ts": "export const blobStore = () => r2BlobStore(env.BLOBS);",
        "src/lib/note.ts": "const blobs = 'BLOBSTORE';",
      }),
    ).toEqual([
      "src/api/export.ts: names the R2 binding BLOBS (only src/server/env.ts, deploy/retention.ts may)",
      "deploy/wipe.ts: names r2BlobStore or r2SweepStore (only src/storage/blobs.ts, src/server/env.ts, deploy/retention.ts may)",
    ]);
  });
});
