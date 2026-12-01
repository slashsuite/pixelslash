import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { orgs } from "./schema";

/* The orphan sweep's marks. Beside `schema.ts`, which `drizzle.config.ts` reads with it; `schema.ts` is at its line cap. */

/**
 * An image the orphan sweep is about to delete: written before the sweep reads the rows a last time
 * and removed after its delete. An upload that names a stored image without putting it writes its
 * row first and then looks here, so one side always sees the other (`src/db/orphans.ts`). A row
 * older than `DELETING_FRESH_MS` is a sweep that died, and uploads ignore it.
 */
export const imageDeletes = sqliteTable(
  "image_deletes",
  {
    orgId: text("org_id")
      .notNull()
      .references(() => orgs.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    at: integer("at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.key] })],
);
