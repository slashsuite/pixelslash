import { Param, SQL, getTableColumns, is, sql } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";

/**
 * A row's cells for `insert ... select`, in table order: `select` cannot fill a column from its
 * default as `insert().values()` does, so every column is listed, from the value or else the
 * default. A null is written as a literal, not a bound parameter, so a row binds only what it holds.
 */
export function tableCells(table: SQLiteTable, row: object): (SQL | Param)[] {
  const given: Record<string, unknown> = { ...row };
  return Object.entries(getTableColumns(table)).map(([key, col]) => {
    const value = given[key];
    if (value === null) return sql`null`;
    if (value !== undefined) return sql.param(value, col);
    if (col.default !== undefined && col.default !== null)
      return is(col.default, SQL) ? col.default : sql.param(col.default, col);
    return sql`null`;
  });
}
