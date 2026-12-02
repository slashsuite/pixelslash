import { sql } from "drizzle-orm";
import { integer, text } from "drizzle-orm/sqlite-core";
import type { A11y } from "@slashsuite/pixelslash-engine/a11y-entry";
import type { Composition } from "@slashsuite/pixelslash-engine/composition-entry";
import type { AiReview, DiffOptions, DiffResult, IgnoreRect, ResolvedDiff } from "./diff-json";
import {
  DIFF_LOCATIONS,
  DIFF_STATUSES,
  FLAKY_POLICIES,
  REVIEW_STATES,
  builds,
  users,
} from "./schema";
import { createdAt } from "./schema-columns";
import { snapshotTimingColumns } from "./schema-timings";

/**
 * The columns of a `snapshots` row (see `snapshots` in `schema.ts`), shared with the
 * `build_shots` view (`schema-unchanged-shots.ts`), which reads as a `snapshots` row. A function, so
 * each caller gets its own builders, and a declaration, so `schema.ts` can call it across the import
 * cycle: `builds` and `users` are read only inside `references`, after both modules have loaded.
 * Beside `schema.ts`, which `drizzle.config.ts` reads with it; `schema.ts` is at its line cap.
 */
export function snapshotColumns() {
  return {
    id: text("id").primaryKey(),
    buildId: text("build_id")
      .notNull()
      .references(() => builds.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    platform: text("platform").notNull(),
    browser: text("browser").notNull(),
    viewport: text("viewport").notNull(),
    theme: text("theme").notNull(),
    tags: text("tags", { mode: "json" }).$type<string[]>().notNull().default([]),
    /** Resolved from the customer's capture config at upload; `{}` means the engine defaults. */
    diffOptions: text("diff_options", { mode: "json" })
      .$type<DiffOptions>()
      .notNull()
      .default(sql`'{}'`),
    /**
     * What the server diff measured with (ob 1495): the config's options above with the project's
     * review-UI overrides laid over them, and each value's source. Null on a shot measured with
     * `diff_options` as uploaded: a CI project's, or one measured before overrides existed.
     */
    resolvedDiff: text("resolved_diff", { mode: "json" }).$type<ResolvedDiff>(),
    /** Areas the diff skips (kept visible in the PNG); `[]` means everything is measured. */
    ignore: text("ignore", { mode: "json" })
      .$type<IgnoreRect[]>()
      .notNull()
      .default(sql`'[]'`),
    envFingerprint: text("env_fingerprint").notNull(),
    imageKey: text("image_key").notNull(),
    /**
     * The layout metrics file (PS-294, `docs/metrics.md`) as a blob beside the PNG; null when the
     * upload had none. Shown only, never part of the shot's identity or its diff.
     */
    metricsKey: text("metrics_key"),
    /**
     * The sha256 (hex) of the uploaded PNG's bytes and its size from the IHDR (ob 1948), computed at
     * upload. Two shots with the same hash are the same bytes, so the diff stores them unchanged
     * without reading either blob; the size is what such a result needs of them. Null on a shot
     * uploaded before this existed (never backfilled) and on a removed marker: the diff then reads
     * the blobs, as it always did.
     */
    imageSha256: text("image_sha256"),
    imageSize: text("image_size", { mode: "json" }).$type<{ width: number; height: number }>(),
    baselineKey: text("baseline_key"),
    diffKey: text("diff_key"),
    diffStatus: text("diff_status", { enum: DIFF_STATUSES }),
    /** What the diff measured; null when the shot was not compared (see `DiffResult`). */
    diffResult: text("diff_result", { mode: "json" }).$type<DiffResult>(),
    /** The baseline's environment differs: needs a new baseline, measured against nothing. */
    rebaselineNeeded: integer("rebaseline_needed", { mode: "boolean" }).notNull().default(false),
    reviewState: text("review_state", { enum: REVIEW_STATES }).notNull().default("pending"),
    /**
     * Set on a shot the diff found unchanged against the same branch's previous shot while that
     * one's change was still undecided (ob 1712): the id of the shot that holds the change, as
     * measured against the accepted baseline. The change stays open here too, so the shot blocks
     * until it is decided, and a decision on either applies to both. No foreign key: a reader
     * treats a missing one as gone.
     */
    carriedFrom: text("carried_from"),
    /**
     * Set on a native shot the diff found while its twin key was stale (PS-297): the id of the web
     * shot whose accepted change made it stale. Stale itself is derived on read (`db/stale.ts`) and
     * needs no column; this one exists so the native shot, which the diff finds unchanged, still
     * waits for a reviewer (`holdsChange`) and the build stays in `changes` until one accepts it.
     * Null on every other shot. No foreign key, like `carried_from`.
     */
    staleOf: text("stale_of"),
    /**
     * The shot this one was compared against (ob 1722): set by the diff from the baseline pick, null
     * when it was compared against nothing and on rows diffed before it existed. Provenance only,
     * read for display (`approvedEarlier` in `review.ts`); no foreign key, like `carried_from`.
     */
    baselineSnapshotId: text("baseline_snapshot_id"),
    /** Who measured `diff_result` (ob 1727): the CLI in CI, or the server. Null until measured, and on older rows. */
    measuredBy: text("measured_by", { enum: DIFF_LOCATIONS }),
    /** The engine version that measured it, beside `measured_by`. */
    engineVersion: text("engine_version"),
    /**
     * What a CI run sent with the shot, unchecked: one `{baselineId, status, diffResult, diffKey}`
     * per baseline it measured against. Finalise validates the one for the server's pick (ob 1727).
     */
    ciResults: text("ci_results", { mode: "json" }).$type<unknown>(),
    /**
     * Why the shot was not measured: a CI result was refused, or the server's diff of it threw (ob
     * 1738). Its build errored naming it, and a re-run measures it again.
     */
    diffError: text("diff_error"),
    reviewedBy: text("reviewed_by").references(() => users.id),
    reviewedAt: integer("reviewed_at", { mode: "timestamp_ms" }),
    /**
     * The shot's flaky policy from its uploaded config (`meta.flaky`, ob 1724): the config is the
     * source of truth, and nothing on the server overrides it. Null when none was sent: `review`.
     */
    flakyPolicy: text("flaky_policy", { enum: FLAKY_POLICIES }),
    /**
     * The open flaky shot this shot was labelled with (ob 1724): detected in this run, marked by hand, or
     * already open for its key when it was uploaded. Null when the shot is not flaky. No foreign
     * key, like `carried_from`.
     */
    flakeId: text("flake_id"),
    /**
     * The shot against main (ob 1723), for the branch page's final review: measured once by the diff,
     * only on a non-default branch, against the newest accepted shot of another branch at the
     * merge-base. `main_baseline_key` is that shot's image, null when there is none (`new`).
     * `main_diff_status` null means not measured against main: a default-branch build, a row older
     * than these columns, a changed environment, or a CI project whose run sent no result for it.
     * The columns mirror `baseline_key`, `diff_status` and `diff_result`, and reuse them when the
     * shot's own baseline already is that shot. `main_diff_key` is unused: nothing writes or reads
     * it, the page draws its boxes from `main_diff_result`. It stays so migration 0013 stays additive.
     */
    mainBaselineKey: text("main_baseline_key"),
    /**
     * The main shot itself, beside `main_baseline_key`: one image is many shots' key since images are
     * stored by hash, and those shots may differ in ignore areas, so whether a stored result against
     * main still stands is read from the shot, as `baseline_snapshot_id` is for the shot's own diff.
     * Null with `main_baseline_key`, and on rows measured before it existed. No foreign key, like
     * `carried_from`.
     */
    mainBaselineSnapshotId: text("main_baseline_snapshot_id"),
    mainDiffKey: text("main_diff_key"),
    mainDiffStatus: text("main_diff_status", { enum: DIFF_STATUSES }),
    mainDiffResult: text("main_diff_result", { mode: "json" }).$type<DiffResult>(),
    /**
     * A sentence describing the change in words (ob 1723), for the change summary. The CLI's judge
     * (a local model) writes it with `upload --judge` (ob 1745), and the pages say so. It is shown
     * only: no review state, threshold or exit code reads it.
     */
    changeNote: text("change_note"),
    /** The project's model on each `change` region (ob 1473); null when no model explained one. */
    aiReview: text("ai_review", { mode: "json" }).$type<AiReview>(),
    /**
     * When the shot was queued for the project's model (ob 1875): explaining runs after the
     * finalise, off the queue. Null when nothing is waiting; older than `EXPLAIN_STALE_MS` is given up.
     */
    aiQueuedAt: integer("ai_queued_at", { mode: "timestamp_ms" }),
    /** Why the model explained no region of this shot, once it stopped trying (ob 1875); null otherwise. */
    aiError: text("ai_error"),
    /**
     * A composition-only project's findings for the shot (ob 1850), as its manifest carries them:
     * what is styled outside the design-system library, and the declared special cases, boxed in
     * image px. Shown only; nothing reads it for a review state. Null for any other project.
     */
    composition: text("composition", { mode: "json" }).$type<Composition>(),
    /**
     * The accessibility scan of the page at settle time (PS-238), as its manifest carries it. Null
     * is "not scanned" (the scan is opt-in), never "nothing found"; a scan that found nothing is
     * `{ violations: [] }`. Shown only; nothing reads it for a review state or an exit code.
     */
    a11y: text("a11y", { mode: "json" }).$type<A11y>(),
    ...snapshotTimingColumns,
    createdAt: createdAt(),
  };
}
