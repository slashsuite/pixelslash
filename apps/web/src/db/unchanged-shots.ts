import { type SQL, and, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import type { Db } from "./db";
import { builds, orgs, projects, snapshots } from "./schema";
import {
  type ShotSource,
  buildShots,
  isSyntheticId,
  unchangedShots,
} from "./schema-unchanged-shots";

/**
 * Row-less unchanged shots (`unchanged_shots`, read through `build_shots`). A reader takes them as
 * any other shot; a writer by id calls `materialise` first, so it only ever writes a real row.
 */

type ShotKey = { name: string; platform: string; browser: string; viewport: string; theme: string };

/** The build and the base an entry's id names: `<build id>~<base id>`. */
function partsOf(id: string): { buildId: string; baseId: string } {
  const at = id.indexOf("~");
  return { buildId: id.slice(0, at), baseId: id.slice(at + 1) };
}

/**
 * `build_shots.id = id`, with the predicate that lets each branch of the view use an index: a real
 * row's `source_id` is its own id, and an entry's id carries its build. Without it the entries'
 * branch is scanned whole, since its id is computed.
 */
export function shotById(id: string): SQL | undefined {
  if (!isSyntheticId(id)) return and(eq(buildShots.id, id), eq(buildShots.sourceId, id));
  return and(eq(buildShots.id, id), eq(buildShots.buildId, partsOf(id).buildId));
}

/**
 * `build_shots.id IN ids`, with each id's `source_id` beside it for the same reason as `shotById`.
 * It binds every id twice: a caller reading in parts gives each part half the parameters.
 */
export function shotsByIds(ids: readonly string[]): SQL | undefined {
  const sources = ids.map((id) => (isSyntheticId(id) ? partsOf(id).baseId : id));
  return and(inArray(buildShots.id, [...ids]), inArray(buildShots.sourceId, sources));
}

/**
 * `build_shots.build_id` among the builds `where` picks, over `builds` and its project and org. SQLite
 * cannot flatten the UNION ALL view into a join, so a reader's terms on `builds` never reach the
 * view's branches and each would scan its table whole; this one reaches both, through their
 * build_id index. Move the terms on builds, projects and orgs in here rather than copy them: here
 * they bind once.
 */
export const amongBuilds = (where: SQL | undefined): SQL =>
  sql`${buildShots.buildId} in (select ${builds.id} from ${builds} inner join ${projects} on ${projects.id} = ${builds.projectId} inner join ${orgs} on ${orgs.id} = ${projects.orgId} where ${where ?? sql`1`})`;

/** A shot's key columns, from a row or the view, to spread into a select. */
export const shotKey = (t: ShotSource) => ({
  name: t.name,
  platform: t.platform,
  browser: t.browser,
  viewport: t.viewport,
  theme: t.theme,
});

const keyColumns = shotKey(snapshots);

const sameKey = (key: ShotKey): SQL | undefined =>
  and(
    eq(snapshots.name, key.name),
    eq(snapshots.platform, key.platform),
    eq(snapshots.browser, key.browser),
    eq(snapshots.viewport, key.viewport),
    eq(snapshots.theme, key.theme),
  );

/**
 * The entry's key, or, once it has gone (another call materialised it), its base's: only when this
 * build holds a row under that key copied from that base, so an id with a foreign base names nothing.
 */
async function keyOf(db: Db, buildId: string, baseId: string): Promise<ShotKey | undefined> {
  const [entry] = await db
    .select({
      name: unchangedShots.name,
      platform: unchangedShots.platform,
      browser: unchangedShots.browser,
      viewport: unchangedShots.viewport,
      theme: unchangedShots.theme,
    })
    .from(unchangedShots)
    .where(and(eq(unchangedShots.buildId, buildId), eq(unchangedShots.baselineSnapshotId, baseId)));
  if (entry) return entry;
  const [base] = await db.select(keyColumns).from(snapshots).where(eq(snapshots.id, baseId));
  if (!base) return undefined;
  const [own] = await db
    .select({ id: snapshots.id })
    .from(snapshots)
    .where(
      and(eq(snapshots.buildId, buildId), sameKey(base), eq(snapshots.baselineSnapshotId, baseId)),
    );
  return own ? base : undefined;
}

/**
 * The id the shot `id` names now. An entry's id outlives the entry: once it is materialised (a
 * write, a finalise that measured it) or held against another base, a link to the old id is the
 * same shot under another id. That id comes back; one that names a shot, or nothing, is as it is.
 */
export async function currentShotId(db: Db, id: string): Promise<string> {
  if (!isSyntheticId(id)) return id;
  const [shown] = await db.select({ id: buildShots.id }).from(buildShots).where(shotById(id));
  if (shown) return id;
  const { buildId, baseId } = partsOf(id);
  const [base] = await db.select(keyColumns).from(snapshots).where(eq(snapshots.id, baseId));
  if (!base) return id;
  const [now] = await db
    .select({ id: buildShots.id })
    .from(buildShots)
    .where(
      and(
        eq(buildShots.buildId, buildId),
        eq(buildShots.name, base.name),
        eq(buildShots.platform, base.platform),
        eq(buildShots.browser, base.browser),
        eq(buildShots.viewport, base.viewport),
        eq(buildShots.theme, base.theme),
      ),
    );
  return now?.id ?? id;
}

/**
 * The real `snapshots` id of the shot `id` names. A real id comes back as it is and nothing is
 * written. An entry's id (`<build id>~<base id>`) is turned into a row: the row the view reads for
 * it is copied into `snapshots` under a new id, with this build's identity, and the entry is
 * deleted, in one batch; the new row's id comes back. Two calls on the same entry write one row
 * (the copy skips a key the build already holds). An id that names nothing comes back as it is,
 * so the caller's own read of it is the not-found.
 */
export async function materialise(db: Db, id: string): Promise<string> {
  if (!isSyntheticId(id)) return id;
  const { buildId, baseId } = partsOf(id);
  const key = await keyOf(db, buildId, baseId);
  if (!key) return id;
  const { copy, drop } = rowOfEntry(db, id);
  await db.batch([copy, drop]);
  const [row] = await db
    .select({ id: snapshots.id })
    .from(snapshots)
    .where(and(eq(snapshots.buildId, buildId), sameKey(key)));
  return row?.id ?? id;
}

/**
 * The two statements that turn the entry `id` into a row, for a caller that knows the entry is the
 * build's own and batches them: the copy (which skips a key the build already holds), then the
 * entry's delete.
 */
export function rowOfEntry(db: Db, id: string) {
  const { buildId, baseId } = partsOf(id);
  const cells = Object.values(getTableColumns(snapshots)).map((col) =>
    col.name === "id" ? sql`${crypto.randomUUID()}` : sql.identifier(col.name),
  );
  return {
    copy: db
      .insert(snapshots)
      .select(sql`select ${sql.join(cells, sql`, `)} from ${buildShots} where ${shotById(id)}`)
      .onConflictDoNothing(),
    drop: db
      .delete(unchangedShots)
      .where(
        and(eq(unchangedShots.buildId, buildId), eq(unchangedShots.baselineSnapshotId, baseId)),
      ),
  };
}

/** `materialise` over several ids, one after another, in order. */
export async function materialiseAll(db: Db, ids: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  await inOrder(ids, async (id) => {
    out.push(await materialise(db, id));
    return true;
  });
  return out;
}
