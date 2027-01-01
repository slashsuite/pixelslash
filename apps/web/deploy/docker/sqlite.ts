import { Database, SQLiteError, type SQLQueryBindings } from "bun:sqlite";
import { statSync } from "node:fs";
import { drizzle as sqliteProxy } from "drizzle-orm/sqlite-proxy";
import type { Db } from "#/db/db";
import { ok, unavailable, type Reading } from "#/lib/reading";

type Method = "run" | "all" | "get" | "values";
type Query = { sql: string; params: unknown[]; method: Method };
type Rows = unknown[][];

// Drizzle 0.45.4 requires an array in its callback type, but mapGetResult needs
// undefined for a missing row. This additional overload is visible program-wide,
// limited to two callbacks. Batch raw gets take a matrix and unwrap row zero.
declare module "drizzle-orm/sqlite-proxy/driver" {
  function drizzle(
    single: (
      sql: string,
      params: unknown[],
      method: Method,
    ) => Promise<{ rows: unknown[] | undefined }>,
    batch: (queries: Query[]) => Promise<{ rows: Rows }[]>,
  ): SqliteRemoteDatabase;
}

function bind(value: unknown): SQLQueryBindings {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "boolean" ||
    value instanceof Uint8Array
  )
    return value;
  throw new TypeError("Unsupported SQLite parameter");
}

const waits = [25, 50, 100, 200];

async function retry<T>(attempt: () => T, i = 0): Promise<T> {
  try {
    return attempt();
  } catch (error) {
    const delay = waits[i];
    if (delay === undefined || !(error instanceof SQLiteError) || error.code !== "SQLITE_BUSY")
      throw error;
    await Bun.sleep(delay);
    return retry(attempt, i + 1);
  }
}

// Prepare one repository statement per call. Reserve transaction control for
// the batch owner, including when a raw query starts with comments.
function execute(connection: Database, { sql, params, method }: Query): Rows {
  const first = sql.replace(/^(?:[\s;]|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/u, "");
  if (/^(?:begin|savepoint|end|commit|rollback|release)\b/iu.test(first))
    throw new Error("Transaction control is reserved for batches");
  using statement = connection.prepare(sql);
  const values = params.map(bind);
  if (method === "run") {
    statement.run(...values);
    return [];
  }
  return statement.values(...values);
}

function configure(connection: Database) {
  connection.exec("PRAGMA foreign_keys = ON");
  connection.exec("PRAGMA busy_timeout = 0");
  if (
    connection.query("PRAGMA foreign_keys").values()[0]?.[0] !== 1 ||
    connection.query("PRAGMA busy_timeout").values()[0]?.[0] !== 0
  )
    throw new Error("Failed to configure SQLite foreign keys and busy timeout");
}

function size(connection: Database): Reading<number> {
  try {
    const bytes = connection
      .query("SELECT page_count * page_size FROM pragma_page_count, pragma_page_size")
      .values()[0]?.[0];
    if (typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0) return ok(bytes);
  } catch {
    return unavailable("SQLite size query failed");
  }
  return unavailable("SQLite did not report a valid size");
}

export function openSelfHostDatabase(path: string) {
  if (
    !path.trim() ||
    path === ":memory:" ||
    path.includes("\0") ||
    /^file:/iu.test(path) ||
    !statSync(path).isFile()
  )
    throw new Error("Expected an existing SQLite file");

  const connection = new Database(path, { create: false, readwrite: true, strict: true });
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    connection.close();
  }
  function current() {
    if (closed) throw new Error("SQLite database is closed");
    return connection;
  }

  function batch(queries: Query[]) {
    current().exec("BEGIN IMMEDIATE");
    try {
      const results = queries.map((query) => ({ rows: execute(connection, query) }));
      connection.exec("COMMIT");
      return results;
    } catch (error) {
      // A busy COMMIT leaves the transaction active. Never send a rollback
      // error to the busy loop, even if the rollback itself reported BUSY.
      try {
        if (connection.inTransaction) connection.exec("ROLLBACK");
        if (connection.inTransaction) throw new Error("Transaction still active", { cause: error });
      } catch (cause) {
        close();
        throw new Error("SQLite rollback failed", { cause });
      }
      throw error;
    }
  }

  try {
    configure(connection);
    const db: Db = sqliteProxy(
      (sql, params, method) =>
        retry(() => {
          const rows = execute(current(), { sql, params, method });
          return { rows: method === "get" ? rows[0] : rows };
        }),
      (queries) => retry(() => batch(queries)),
    );
    db.transaction = async () => {
      throw new Error("Interactive transactions are unsupported");
    };
    return {
      db,
      databaseBytes: async (): Promise<Reading<number>> =>
        closed ? unavailable("SQLite database is closed") : size(connection),
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
