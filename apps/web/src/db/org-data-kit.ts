import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { sql } from "drizzle-orm";
import type { Db } from "./db";

/**
 * Where an org's rows are, read from the database itself rather than a list kept by hand: every
 * table, and for each the foreign keys by which deleting an org deletes its rows. The guard
 * (`org-data-guard.test.ts`) fails on a table that holds org data but is not reached this way, and
 * the purge test (`org-purge-d1.test.ts`) counts an org's rows in every table it finds. Tests only.
 */

/** One foreign key of `table`: its columns, the table and columns they point at, and its ON DELETE. */
export type ForeignKey = {
  table: string;
  from: string[];
  parent: string;
  to: string[];
  onDelete: string;
};

/** A table whose rows go when their org's row does: the cascading keys from it up to `orgs`. */
export type OrgTable = { name: string; path: ForeignKey[] };

export type OrgDataMap = {
  /** Every table of the schema, without SQLite's and D1's own. */
  tables: string[];
  /** The tables an org's delete reaches, `orgs` itself first (its path is empty). */
  reached: OrgTable[];
};

const q = (name: string) => `"${name.replaceAll('"', '""')}"`;

const values = (db: Db, query: string) => db.values(sql.raw(query));

/** The foreign keys of `table`, a composite key as one. */
async function foreignKeys(db: Db, table: string): Promise<ForeignKey[]> {
  // id, seq, table, from, to, on_update, on_delete, match
  const rows = await values(db, `PRAGMA foreign_key_list(${q(table)})`);
  const byId = new Map<number, ForeignKey>();
  for (const [id, , parent, from, to, , onDelete] of rows) {
    const key = byId.get(Number(id)) ?? {
      table,
      from: [],
      parent: String(parent),
      to: [],
      onDelete: String(onDelete),
    };
    key.from.push(String(from));
    // A key that names no columns points at the parent's primary key; none in this schema does.
    if (typeof to !== "string")
      throw new Error(`${table}: a foreign key to ${String(parent)} names no column`);
    key.to.push(to);
    byId.set(Number(id), key);
  }
  return [...byId.values()];
}

/** The NOT NULL columns of `table`: a cascade on a column that may be null misses the rows where it is. */
async function notNullColumns(db: Db, table: string): Promise<Set<string>> {
  // cid, name, type, notnull, dflt_value, pk
  const rows = await values(db, `PRAGMA table_info(${q(table)})`);
  return new Set(rows.filter((r) => Number(r[3]) === 1).map((r) => String(r[1])));
}

/** Read the map from `db`'s schema. */
export async function orgDataMap(db: Db): Promise<OrgDataMap> {
  const tables = (
    await values(
      db,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY name",
    )
  ).map(([name]) => String(name));
  const keys = new Map(
    await Promise.all(
      tables.map(async (table) => {
        const [notNull, all] = await Promise.all([
          notNullColumns(db, table),
          foreignKeys(db, table),
        ]);
        const cascading = all.filter(
          (k) => k.onDelete.toUpperCase() === "CASCADE" && k.from.every((c) => notNull.has(c)),
        );
        return [table, cascading] as const;
      }),
    ),
  );
  // Breadth first from `orgs`, so each table gets its shortest path.
  const paths = new Map<string, ForeignKey[]>([["orgs", []]]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const table of tables) {
      if (paths.has(table)) continue;
      const via = (keys.get(table) ?? []).find((k) => paths.has(k.parent));
      if (!via) continue;
      paths.set(table, [via, ...(paths.get(via.parent) ?? [])]);
      grew = true;
    }
  }
  return { tables, reached: [...paths].map(([name, path]) => ({ name, path })) };
}

/** The alias of the `i`th table joined along a path, `t0` the table itself. */
const alias = (i: number) => `t${i}`;

/** The FROM clause and the column naming the org, for a select of `table`'s rows along its path. */
function alongPath({ name, path }: OrgTable) {
  const joins = path
    .slice(0, -1)
    .map((key, i) => {
      const on = key.from.map(
        (c, j) => `${alias(i)}.${q(c)} = ${alias(i + 1)}.${q(key.to[j] ?? "")}`,
      );
      return `JOIN ${q(key.parent)} ${alias(i + 1)} ON ${on.join(" AND ")}`;
    })
    .join(" ");
  const last = path.at(-1);
  const column = last ? `${alias(path.length - 1)}.${q(last.from[0] ?? "")}` : `${alias(0)}."id"`;
  return { from: `${q(name)} ${alias(0)} ${joins}`, column };
}

/**
 * How many rows of `table` belong to `orgId`: a join along its path up to the key that names
 * the org. `orgId` is bound, never spliced.
 */
export async function orgRowCount(db: Db, table: OrgTable, orgId: string): Promise<number> {
  const { from, column } = alongPath(table);
  const query = sql`SELECT count(*) FROM ${sql.raw(from)} WHERE ${sql.raw(column)} = ${orgId}`;
  const [[count] = [0]] = await db.values<[number]>(query);
  return count;
}

/** Every reached table's row count for `orgId`, by table name. */
export async function orgRowCounts(db: Db, map: OrgDataMap, orgId: string) {
  const counts = await Promise.all(
    map.reached.map(async (table) => [table.name, await orgRowCount(db, table, orgId)] as const),
  );
  return Object.fromEntries(counts);
}

/** A value of SQLite type `type` for a column with no default, unique per call. */
let made = 0;
function filler(type: string): unknown {
  made += 1;
  if (/INT/i.test(type)) return made;
  if (/REAL|FLOA|DOUB/i.test(type)) return made;
  return `seed-${made}`;
}

/**
 * Give `orgId` at least one row in every table `map` reaches that has none yet, tables in the
 * order the map found them (a parent before its children). Each NOT NULL column without a default
 * gets a filler, each foreign key a row the org already has in the parent table, and every key to
 * `users`, nullable or not, `userId`: a person's mark on the org's rows (reviewed by, cleared by)
 * must not hold the org's delete back. Tests only; rows built from the schema, not from the app.
 */
export async function seedEveryOrgTable(db: Db, map: OrgDataMap, orgId: string, userId: string) {
  // In turn: a child needs its parent's row first.
  await inOrder(map.reached, async (table) => {
    if ((await orgRowCount(db, table, orgId)) === 0)
      await seedOne(db, table, { map, orgId, userId });
    return true;
  });
  // Rows the app made keep their nullable marks empty; set them, so every key to users is tested.
  await Promise.all(map.reached.map((table) => markByUser(db, table, orgId, userId)));
}

/** Point every nullable key to `users` on `orgId`'s rows of `table` at `userId`. */
async function markByUser(db: Db, table: OrgTable, orgId: string, userId: string) {
  const [keys, notNull] = await Promise.all([
    foreignKeys(db, table.name),
    notNullColumns(db, table.name),
  ]);
  const columns = keys
    .filter((key) => key.parent === "users")
    .flatMap((key) => key.from)
    .filter((c) => !notNull.has(c));
  if (columns.length === 0) return;
  const { from, column } = alongPath(table);
  const set = sql.join(
    columns.map((c) => sql`${sql.raw(q(c))} = ${userId}`),
    sql.raw(", "),
  );
  await db.run(
    sql`UPDATE ${sql.raw(q(table.name))} SET ${set} WHERE rowid IN (SELECT t0.rowid FROM ${sql.raw(from)} WHERE ${sql.raw(column)} = ${orgId})`,
  );
}

type Seed = { map: OrgDataMap; orgId: string; userId: string };

async function seedOne(db: Db, table: OrgTable, { map, orgId, userId }: Seed) {
  // cid, name, type, notnull, dflt_value, pk
  const columns = await values(db, `PRAGMA table_info(${q(table.name)})`);
  const keys = await foreignKeys(db, table.name);
  const row = new Map<string, unknown>();
  for (const key of keys) {
    if (key.parent === "users") for (const c of key.from) row.set(c, userId);
  }
  const parents = keys.filter(
    (key) =>
      key.parent !== "users" &&
      key.parent !== table.name &&
      key.from.some((c) => columns.some((r) => r[1] === c && Number(r[3]) === 1)),
  );
  const found = await Promise.all(
    parents.map(async (key) => {
      const parent = map.reached.find((t) => t.name === key.parent);
      if (!parent) throw new Error(`${table.name}: ${key.parent} is not an org table to point at`);
      const { from, column } = alongPath(parent);
      const picked = key.to.map((c) => `t0.${q(c)}`).join(", ");
      const [hit] = await db.values(
        sql`SELECT ${sql.raw(picked)} FROM ${sql.raw(from)} WHERE ${sql.raw(column)} = ${orgId} LIMIT 1`,
      );
      if (!hit)
        throw new Error(`${table.name}: org ${orgId} has no row in ${key.parent} to point at`);
      return [key, hit] as const;
    }),
  );
  for (const [key, hit] of found) key.from.forEach((c, i) => row.set(c, hit[i]));
  if (table.path.length === 0) throw new Error("orgs is seeded by the app, not here");
  for (const [, name, type, notNull, dflt] of columns) {
    if (row.has(String(name)) || Number(notNull) !== 1 || dflt !== null) continue;
    row.set(String(name), filler(String(type)));
  }
  const names = [...row.keys()].map(q).join(", ");
  const bound = sql.join(
    [...row.values()].map((v) => sql`${v}`),
    sql.raw(", "),
  );
  await db.run(sql`INSERT INTO ${sql.raw(q(table.name))} (${sql.raw(names)}) VALUES (${bound})`);
}
