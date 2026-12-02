import { index, integer, primaryKey, sqliteTable, sqliteView, text } from "drizzle-orm/sqlite-core";
import { DIFF_STATUSES, REVIEW_STATES, builds, snapshots, users } from "./schema";
import { createdAt } from "./schema-columns";
import { snapshotColumns } from "./schema-snapshot-columns";

/* Row-less unchanged shots. Beside `schema.ts`, which `drizzle.config.ts` reads with it; `schema.ts` is at its line cap. */

/**
 * An unchanged shot held without a `snapshots` row of its own: the shot of `build_id` under the key
 * is the same as `baseline_snapshot_id` (always a real `snapshots` row, which retention keeps for it,
 * `retention.ts`), so only what is this build's own is stored. It reads as a full row through
 * `build_shots`; a write to one turns it into a real row first (`materialise`,
 * `unchanged-shots.ts`). No foreign key on the base, like `carried_from`.
 */
export const unchangedShots = sqliteTable(
  "unchanged_shots",
  {
    buildId: text("build_id")
      .notNull()
      .references(() => builds.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    platform: text("platform").notNull(),
    browser: text("browser").notNull(),
    viewport: text("viewport").notNull(),
    theme: text("theme").notNull(),
    baselineSnapshotId: text("baseline_snapshot_id").notNull(),
    reviewState: text("review_state", { enum: REVIEW_STATES }).notNull().default("pending"),
    /** Who accepted the build the entry is in, and when (`decideAll`); the default branch's accept sets only the time. */
    reviewedBy: text("reviewed_by").references(() => users.id),
    reviewedAt: integer("reviewed_at", { mode: "timestamp_ms" }),
    mainBaselineSnapshotId: text("main_baseline_snapshot_id"),
    mainDiffStatus: text("main_diff_status", { enum: DIFF_STATUSES }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.buildId, t.name, t.platform, t.browser, t.viewport, t.theme] }),
    index("unchanged_baseline_idx").on(t.baselineSnapshotId),
  ],
);

/**
 * Every shot of every build: the `snapshots` rows, and each `unchanged_shots` entry read as the row it
 * stands for (migration 0046). An entry's `id` is `<build id>~<base id>` (no real id holds a `~`) and
 * its `source_id` the base's id; a real row's `source_id` is its own `id`. Readers of a build's shots
 * read here; a write goes to `snapshots`, after `materialise`. The view names its columns, so a
 * column added to `snapshots` is added here and to a migration that recreates the view.
 */
export const buildShots = sqliteView("build_shots", {
  ...snapshotColumns(),
  sourceId: text("source_id").notNull(),
  /** A row's `rowid`, the order its build sent it in; null for an entry. A view has no `rowid`. */
  seq: integer("seq"),
}).existing();

/** Where a query reads shots from: the rows, or every shot through the view. */
export type ShotSource = typeof snapshots | typeof buildShots;

/** The SQL name of a source, for a fragment that writes it out (`cacheHit`, `ranCompare`). */
export const sourceName = (t: ShotSource): "snapshots" | "build_shots" =>
  t === snapshots ? "snapshots" : "build_shots";

/** Whether an id names an `unchanged_shots` entry rather than a `snapshots` row. */
export const isSyntheticId = (id: string): boolean => id.includes("~");
