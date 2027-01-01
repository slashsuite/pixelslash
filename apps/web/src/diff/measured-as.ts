import { and, eq, inArray } from "drizzle-orm";
import type { BaselineSnapshot } from "#/db/baselines";
import type { Db } from "#/db/db";
import { snapshots } from "#/db/schema";
import { sentBaselineIds } from "./ci-result";

/**
 * The id a CI run's result for `pick` was sent under: the pick's own, or that of a shot with the
 * same image and ignore areas, which are all a result reads of its baseline. An unchanged shot held
 * without a row is named by its base's id, and a flag or a review gives it a row, and so an id of
 * its own, while the CI run measures.
 */
export async function measuredAs(
  db: Db,
  stored: unknown,
  pick: Pick<BaselineSnapshot, "id" | "imageKey" | "ignore">,
): Promise<string> {
  const ids = sentBaselineIds(stored);
  if (ids.length === 0 || ids.includes(pick.id)) return pick.id;
  const [same] = await db
    .select({ id: snapshots.id })
    .from(snapshots)
    .where(
      and(
        inArray(snapshots.id, ids),
        eq(snapshots.imageKey, pick.imageKey),
        eq(snapshots.ignore, pick.ignore),
      ),
    );
  return same?.id ?? pick.id;
}
