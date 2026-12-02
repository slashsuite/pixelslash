import { sql } from "drizzle-orm";
import { snapshots } from "./schema";
import { type ShotSource, sourceName } from "./schema-unchanged-shots";

/**
 * A shot whose bytes matched its baseline (PS-336): the server read nothing and ran no compare, so
 * it is counted as a shot and left out of every compare count and time. Stored rows say so three
 * ways: a hash equal to the baseline's, the 0 ms `timedComparer` wrote on this path until PS-336
 * (rows are not rewritten), or, for a hit older than the timing, the hash with a null time. CI is
 * no hit on the same bytes: the CLI has no such shortcut, it fetched the baseline and compared. Written
 * with the table's own name because a query without a join would leave a Drizzle column unqualified,
 * and inside the subquery that would read the baseline's row. Always 0 or 1, never NULL.
 */
export const cacheHit = (t: ShotSource = snapshots) => {
  const s = sql.identifier(sourceName(t));
  return sql<boolean>`coalesce(${s}.measured_by is not 'ci' and ${s}.diff_status = 'unchanged' and (${s}.diff_ms = 0 or ${s}.image_sha256 = (select baseline.image_sha256 from snapshots as baseline where baseline.id = ${s}.baseline_snapshot_id)), 0)`.mapWith(
    Boolean,
  );
};
