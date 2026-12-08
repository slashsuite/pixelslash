import type { BatchItem, BatchResponse } from "drizzle-orm/batch";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";

/**
 * The repository layer's seam. Every query in `src/db` takes this, never D1 itself: D1 in
 * production, in-memory SQLite in tests, and any async Drizzle SQLite driver for a self-host.
 * `batch` runs its statements in order as one transaction: all of them or none.
 */
export type Db = BaseSQLiteDatabase<"async", unknown> & {
  batch<U extends BatchItem<"sqlite">, T extends Readonly<[U, ...U[]]>>(
    batch: T,
  ): Promise<BatchResponse<T>>;
};

/** Thrown when a row does not exist or the viewer may not see it; the two are one 404. */
export class NotFoundError extends Error {
  constructor(what: string) {
    super(`${what} not found`);
    this.name = "NotFoundError";
  }
}

/** The viewer can see the row but may not do this to it (a member who is not an owner): a 403. */
export class ForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ForbiddenError";
  }
}
