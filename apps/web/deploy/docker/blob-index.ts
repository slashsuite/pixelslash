import { Database } from "bun:sqlite";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  check,
  pathFor,
  prepareRoot,
  privateEntry,
  privateFile,
  syncDir,
  verify,
  recover,
  type Payload,
} from "./blob-files";

export type Mode = "create" | "existing" | "maintenance" | "dry-run";
export class BlobBusy extends Error {
  constructor() {
    super("Blob storage busy");
  }
}
export class Uncertain extends Error {
  constructor() {
    super("Unknown blob transaction outcome");
  }
}
function failure(error: unknown): never {
  if (error instanceof Error && "code" in error && error.code === "SQLITE_BUSY")
    throw new BlobBusy();
  throw error;
}
const identity = "CREATE TABLE identity (token TEXT PRIMARY KEY) STRICT";
const objects =
  "CREATE TABLE objects (key TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, size INTEGER NOT NULL, digest TEXT NOT NULL, type TEXT NOT NULL, uploaded INTEGER NOT NULL) STRICT";
type Row = Payload & { key: string; type: string; uploaded: number };

function scalar(db: Database, sql: string) {
  return db.query(sql).values()[0]?.[0];
}
function connect(path: string, mode: Mode) {
  if (mode === "create") fs.closeSync(fs.openSync(path, "wx", 0o600));
  privateEntry(path);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const side = fs.lstatSync(path + suffix, { throwIfNoEntry: false });
    if (side) {
      check(suffix === "-journal");
      privateFile(side);
    }
  }
  const db = new Database(path, { readonly: mode === "dry-run", create: false });
  try {
    db.run("PRAGMA busy_timeout=0");
    check(scalar(db, "PRAGMA locking_mode") === "normal");
    check(scalar(db, "PRAGMA journal_mode") === "delete");
    // EXTRA also syncs the journal directory before old bytes can be reclaimed.
    db.run("PRAGMA synchronous=EXTRA");
    check(scalar(db, "PRAGMA synchronous") === 3 && scalar(db, "PRAGMA busy_timeout") === 0);
    return db;
  } catch (error) {
    db.close();
    return failure(error);
  }
}
function schema(db: Database, index: boolean, create?: string) {
  const tables = index ? [identity, objects] : [identity];
  if (create) {
    db.run("BEGIN IMMEDIATE");
    for (const sql of tables) db.run(sql);
    db.run("INSERT INTO identity VALUES (?)", [create]);
    db.run("PRAGMA user_version=1");
    db.run("COMMIT");
  }
  check(scalar(db, "PRAGMA user_version") === 1);
  const found = db
    .query<{ sql: string }, []>("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name")
    .all();
  check(found.length === tables.length && found.every(({ sql }, i) => sql === tables[i]));
  const tokens = db.query<{ token: string }, []>("SELECT token FROM identity LIMIT 2").all();
  const token = tokens[0]?.token;
  check(tokens.length === 1 && token);
  return token;
}
function guard(root: string, mode: Mode, exclusive: boolean) {
  const db = connect(join(root, "guard.sqlite"), mode);
  try {
    if (mode === "create") schema(db, false, randomUUID());
    db.run(exclusive ? "BEGIN EXCLUSIVE" : "BEGIN");
    const token = schema(db, false);
    return { db, token };
  } catch (error) {
    db.close();
    return failure(error);
  }
}
export function lease(root: string, token: string, mode: Mode) {
  prepareRoot(root, false);
  const lock = guard(root, mode === "dry-run" ? mode : "maintenance", false);
  if (lock.token !== token) {
    lock.db.close();
    throw new Error("Blob guard changed");
  }
  return lock.db;
}
function validate(row: Row) {
  check(/^(?:orgs\/[\w.-]+|ops\/size-alert)\/[\w./-]+$/.test(row.key));
  check(row.key.split("/").every((s) => s && s !== "." && s !== ".."));
  check(!row.key.startsWith("ops/") || row.key.split("/").length === 3);
  check(Number.isSafeInteger(row.size) && row.size >= 0);
  check(Number.isSafeInteger(row.uploaded) && Number.isFinite(new Date(row.uploaded).getTime()));
  check(/^[a-f0-9]{64}$/.test(row.digest));
  pathFor("", row.id);
  return row;
}
function scan(db: Database, dir: string) {
  check(scalar(db, "PRAGMA integrity_check") === "ok");
  for (const row of db.query<Row, []>("SELECT * FROM objects").iterate()) {
    verify(dir, validate(row), true);
  }
  const live = db.query("SELECT 1 FROM objects WHERE id=?");
  recover(dir, (id) => Boolean(live.get(id)));
}
export function activate(root: string, mode: Mode) {
  check(["create", "existing", "maintenance", "dry-run"].includes(mode));
  const fresh = mode === "create";
  prepareRoot(root, fresh);
  const exclusive = fresh || mode === "existing";
  const lock = guard(root, mode, exclusive);
  try {
    const { token } = lock;
    const dir = pathFor(root, token);
    if (fresh) fs.mkdirSync(dir, { mode: 0o700 });
    check(privateEntry(dir, true).dev === privateEntry(root, true).dev);
    const db = connect(join(root, "index.sqlite"), mode);
    try {
      check(schema(db, true, fresh ? token : undefined) === token);
      if (exclusive) {
        check(scalar(lock.db, "PRAGMA integrity_check") === "ok");
        scan(db, dir);
        syncDir(root);
      }
      return { db, dir, token };
    } catch (error) {
      db.close();
      return failure(error);
    }
  } finally {
    lock.db.close();
  }
}

export function transaction<T>(db: Database, readonly: boolean, work: () => T) {
  let committing = false;
  try {
    db.run(readonly ? "BEGIN" : "BEGIN IMMEDIATE");
    const result = work();
    committing = true;
    db.run("COMMIT");
    return result;
  } catch (error) {
    if (committing && !db.inTransaction) throw new Uncertain();
    try {
      if (db.inTransaction) db.run("ROLLBACK");
      check(!db.inTransaction);
    } catch {
      throw new Uncertain();
    }
    return failure(error);
  }
}
export function find(db: Database, key: string) {
  const row = db.query<Row, [string]>("SELECT * FROM objects WHERE key=?").get(key);
  return row && validate(row);
}
export function replace(db: Database, row: Row) {
  const prior = find(db, row.key);
  validate(row);
  db.run(
    "INSERT INTO objects VALUES (?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET id=excluded.id,size=excluded.size,digest=excluded.digest,type=excluded.type,uploaded=excluded.uploaded",
    [row.key, row.id, row.size, row.digest, row.type, row.uploaded],
  );
  return prior ? [prior.id] : [];
}
export function remove(db: Database, keys: string[]) {
  const ids: string[] = [];
  for (const key of keys) {
    const row = find(db, key);
    if (row) {
      db.query("DELETE FROM objects WHERE key=?").run(key);
      ids.push(row.id);
    }
  }
  return ids;
}
export function list(db: Database, dir: string, page: boolean) {
  const rows = db
    .query<Row, [string, string]>(
      "SELECT * FROM objects WHERE key>=? AND key<? ORDER BY key" + (page ? " LIMIT 1001" : ""),
    )
    .all(dir + "/", dir + "0");
  for (const row of rows) validate(row);
  const more = page && rows.length > 1000;
  if (more) rows.pop();
  return {
    more,
    blobs: rows.map(({ key, size, uploaded }) => ({ key, size, uploaded: new Date(uploaded) })),
  };
}
