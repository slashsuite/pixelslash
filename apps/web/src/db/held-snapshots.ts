import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { Param, SQL, eq, getTableColumns, is, sql } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { timeIf, type PartTimer } from "#/server/server-timing";
import { type SnapshotKey, snapshotKeyOf } from "./baselines";
import {
  type Build,
  type SnapshotInput,
  BuildFinalisedError,
  fieldsOf,
  stillUploading,
} from "./builds";
import { MAX_PARAMS } from "./chunks";
import type { Db } from "./db";
import { labelOpenFlakes } from "./flakes";
import { heldImages } from "./held-images";
import { type UploadHooks, refusedByHash } from "./image-deletes";
import { dropTaken, entryKeyed, holdsOfSent, rowKeys } from "./held-entries";
import { tableCells } from "./insert-select";
import { snapshots } from "./schema";
import { unchangedShots } from "./schema-unchanged-shots";

/**
 * Held, unchanged shots registered in one pass: the rows of many shots whose PNGs the project
 * already holds, written a few statements at a time instead of one request and one insert each.
 */

/** One shot registered by hash: its meta, and the hash of an image the project holds. */
export type HeldShot = { input: SnapshotInput; sha256: string };

const IDENTITY = new Set(["id", "buildId", "name", "platform", "browser", "viewport", "theme"]);

/**
 * Pack rows into statements that each bind at most `MAX_PARAMS` parameters (D1's limit). Each is one
 * VALUES list, not a UNION ALL of selects: D1 allows a compound select only five terms.
 */
function statementsOf(
  table: SQLiteTable,
  buildId: string,
  rows: object[],
  { also, binds: alsoBinds }: { also: SQL; binds: number } = { also: sql``, binds: 0 },
): SQL[] {
  const statements: SQL[][] = [];
  // Each statement's guard binds the build id once, and `also` what it binds.
  const guard = 1 + alsoBinds;
  let binds = MAX_PARAMS;
  for (const row of rows) {
    const cells = tableCells(table, row);
    const own = cells.filter((c) => is(c, Param)).length;
    if (binds + own > MAX_PARAMS) {
      statements.push([]);
      binds = guard;
    }
    (statements.at(-1) ?? []).push(sql`(${sql.join(cells, sql`, `)})`);
    binds += own;
  }
  return statements.map(
    (values) =>
      sql`select * from (values ${sql.join(values, sql`, `)}) as sent ${stillUploading(buildId)}${also}`,
  );
}

/**
 * `and` the build holds no row under the sent entry's key, for `statementsOf`: a PUT of the key
 * between the batch's decision and its write took the key, so the entry is not written. A VALUES
 * list names its columns `column1`, `column2`, ... in table order.
 */
function noRowUnder(buildId: string): { also: SQL; binds: number } {
  const order = Object.keys(getTableColumns(unchangedShots));
  const sent = (key: string) => sql.raw(`sent."column${order.indexOf(key) + 1}"`);
  const same = (["name", "platform", "browser", "viewport", "theme"] as const).map(
    (key) => sql` and ${snapshots[key]} = ${sent(key)}`,
  );
  return {
    also: sql` and not exists (select 1 from ${snapshots} where ${snapshots.buildId} = ${buildId}${sql.join(same)})`,
    binds: 1,
  };
}

/**
 * Register many shots whose PNGs the project already holds, in one pass: the build is checked by
 * the caller once, the held images are looked up together and the rows are written a statement
 * at a time with several rows each, not one request and one insert per shot. A shot gets the row
 * `putSnapshot` gives a by-hash shot sent with no metrics, flaky-shot record or CI results, and the
 * same flaky-shot label (`labelFlake` with no record). A hash the project no longer holds is named in
 * `missing` and its shots are not stored; the client sends those with their files. A key sent
 * twice keeps its last shot, as a PUT sent twice does.
 *
 * Once written, the rows are checked against the orphan sweep (`refusedByHash`): a row whose image
 * the sweep may have deleted is removed again and its hash named in `missing`, as for a hash not held.
 * A shot that is its pick over again (`heldBase`) is written as an `unchanged_shots` entry, not a row:
 * no image, no measurement and a third of a row's index writes. `unchanged` gives the places in
 * `sent` of those shots; with `onlyUnchanged` they are all that is stored, and the client sends the rest.
 *
 * `hooks` are for tests only.
 */
export async function putHeldSnapshots(
  { db, timer, hooks }: { db: Db; timer?: PartTimer | undefined; hooks?: UploadHooks | undefined },
  build: Build,
  sent: HeldShot[],
  onlyUnchanged = false,
): Promise<{ stored: number; missing: string[]; unchanged: number[] }> {
  if (build.status !== "uploading") throw new BuildFinalisedError();
  const hashes = [...new Set(sent.map((s) => s.sha256))];
  const held = await timeIf(timer, "db", () => heldImages(db, build.projectId, hashes));
  const missing = hashes.filter((h) => !held.has(h));
  const byKey = new Map<string, typeof snapshots.$inferInsert>();
  const places = new Map<string, number>();
  for (const [place, { input, sha256 }] of sent.entries()) {
    const image = held.get(sha256);
    if (!image) continue;
    const { name, platform, browser, viewport, theme } = input;
    places.set(snapshotKeyOf(input), place);
    byKey.set(snapshotKeyOf(input), {
      id: crypto.randomUUID(),
      buildId: build.id,
      name,
      platform,
      browser,
      viewport,
      theme,
      ...fieldsOf(input, image, { metricsKey: null, ciResults: null, flake: null }),
    });
  }
  const holds = await timeIf(timer, "db", () => holdsOfSent(db, build, byKey));
  const rows = onlyUnchanged
    ? []
    : [...byKey].filter(([key]) => !holds.held.has(key)).map(([, row]) => row);
  const entries = [...holds.held].map(([key, base]) =>
    entryOf(build.id, byKey.get(key) ?? fail(), base, holds.onBranch),
  );
  await hooks?.beforeEntries?.();
  const stored = await writeRows({ db, timer }, build.id, rows);
  // A key held as an entry before, or by a request meanwhile, now takes its row instead.
  if (rows.length > 0) await timeIf(timer, "db", () => dropTaken(db, build.id));
  stored.push(...(await writeEntries({ db, timer }, build.id, entries)));
  // A finalise between the check above and a statement leaves that statement's shots unwritten. An
  // entry a PUT's row took the key from is not written either, and that shot is stored as the row.
  const taken = await rowsTaking(db, build.id, stored, entries);
  if (stored.length + taken !== rows.length + entries.length) throw new BuildFinalisedError();
  const images = [...held].map(([sha256, { imageKey }]) => ({ imageKey, sha256 }));
  const marked = await timeIf(timer, "db", () => refusedByHash(db, build.projectId, images, hooks));
  const imageOfRow = (key: SnapshotKey) => byKey.get(snapshotKeyOf(key));
  const refused = stored.filter((s) => marked.has(imageOfRow(s.key)?.imageKey ?? ""));
  await inOrder(refused, async (s) => {
    await timeIf(timer, "db", () =>
      s.id === null
        ? db.delete(unchangedShots).where(entryKeyed(build.id, s.key))
        : db.delete(snapshots).where(eq(snapshots.id, s.id)),
    );
    return true;
  });
  const kept = stored.filter((s) => !refused.includes(s));
  const refusedHashes = refused.map((s) => imageOfRow(s.key)?.imageSha256 ?? "");
  const keptRows = kept.flatMap((s) => (s.id === null ? [] : [{ ...s, id: s.id }]));
  await timeIf(timer, "flake", () => labelOpenFlakes(db, build.projectId, keptRows));
  return {
    stored: kept.length,
    missing: [...new Set([...missing, ...refusedHashes])],
    unchanged: kept.flatMap((s) =>
      s.id === null ? [places.get(snapshotKeyOf(s.key)) ?? fail()] : [],
    ),
  };
}

/** How many of `entries` were not written because the build now holds a row under the key. */
async function rowsTaking(
  db: Db,
  buildId: string,
  stored: Stored[],
  entries: (typeof unchangedShots.$inferInsert)[],
): Promise<number> {
  const written = new Set(stored.map((s) => snapshotKeyOf(s.key)));
  const unwritten = entries.filter((e) => !written.has(snapshotKeyOf(e)));
  if (unwritten.length === 0) return 0;
  const names = [...new Set(unwritten.map((e) => e.name))];
  const held = new Set(await rowKeys(db, buildId, names));
  return unwritten.filter((e) => held.has(snapshotKeyOf(e))).length;
}

const fail = (): never => {
  throw new Error("a held key has no row");
};

/** A shot as written: a row's id (null for an entry), its flaky-shot label and its key. */
type Stored = { id: string | null; flakeId: string | null; key: SnapshotKey };

/** The entry that holds a shot against `base`: off the default branch, its result against main too. */
function entryOf(
  buildId: string,
  { name, platform, browser, viewport, theme }: SnapshotKey,
  base: string,
  onBranch: boolean,
): typeof unchangedShots.$inferInsert {
  const key = { buildId, name, platform, browser, viewport, theme, baselineSnapshotId: base };
  // The default branch's shots are accepted by its finalise; an entry is accepted as it is written,
  // so the accept writes it no second time.
  if (!onBranch) return { ...key, reviewState: "accepted", reviewedAt: new Date() };
  return { ...key, mainBaselineSnapshotId: base, mainDiffStatus: "unchanged" };
}

/** `excluded.<column>` for every column but the key's, for an upsert of `rows`. */
function upsertSet(table: SQLiteTable, rows: object[]) {
  return Object.fromEntries(
    Object.entries(getTableColumns(table))
      .filter(([key]) => !IDENTITY.has(key) && rows.some((r) => key in r))
      .map(([key, col]) => [key, sql.raw(`excluded."${col.name}"`)]),
  );
}

type Writes = { db: Db; timer?: PartTimer | undefined };

async function writeRows(
  { db, timer }: Writes,
  buildId: string,
  rows: (typeof snapshots.$inferInsert)[],
) {
  const set = upsertSet(snapshots, rows);
  const stored: Stored[] = [];
  await inOrder(statementsOf(snapshots, buildId, rows), async (select) => {
    const out = await timeIf(timer, "db", () =>
      db
        .insert(snapshots)
        .select(select)
        .onConflictDoUpdate({
          target: [
            snapshots.buildId,
            snapshots.name,
            snapshots.platform,
            snapshots.browser,
            snapshots.viewport,
            snapshots.theme,
          ],
          set,
        })
        .returning({
          id: snapshots.id,
          flakeId: snapshots.flakeId,
          name: snapshots.name,
          platform: snapshots.platform,
          browser: snapshots.browser,
          viewport: snapshots.viewport,
          theme: snapshots.theme,
        }),
    );
    for (const { id, flakeId, ...key } of out) stored.push({ id, flakeId, key });
    return true;
  });
  return stored;
}

async function writeEntries(
  { db, timer }: Writes,
  buildId: string,
  entries: (typeof unchangedShots.$inferInsert)[],
) {
  const set = upsertSet(unchangedShots, entries);
  const stored: Stored[] = [];
  await inOrder(
    statementsOf(unchangedShots, buildId, entries, noRowUnder(buildId)),
    async (select) => {
      const out = await timeIf(timer, "db", () =>
        db
          .insert(unchangedShots)
          .select(select)
          .onConflictDoUpdate({
            target: [
              unchangedShots.buildId,
              unchangedShots.name,
              unchangedShots.platform,
              unchangedShots.browser,
              unchangedShots.viewport,
              unchangedShots.theme,
            ],
            set,
          })
          .returning({
            name: unchangedShots.name,
            platform: unchangedShots.platform,
            browser: unchangedShots.browser,
            viewport: unchangedShots.viewport,
            theme: unchangedShots.theme,
          }),
      );
      for (const key of out) stored.push({ id: null, flakeId: null, key });
      return true;
    },
  );
  return stored;
}
