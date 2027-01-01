import { and, eq, exists, inArray, isNull, sql } from "drizzle-orm";
import {
  type Baselines,
  type SnapshotKey,
  type PickOptions,
  type PickedShot,
  baselineFor,
  pickOptions,
  selectBaselines,
  snapshotKeyOf,
} from "./baselines";
import type { Build } from "./builds";
import { inChunks } from "./chunks";
import type { Db } from "./db";
import { effectiveDefaultBranch, parentJoin, parentProjects } from "./effective";
import { flakes, projects, snapshots } from "./schema";
import { unchangedShots } from "./schema-unchanged-shots";
import { NATIVE } from "./stale";
import { shotKey } from "./unchanged-shots";

/**
 * Which shots of a build are held as `unchanged_shots` entries rather than rows: a shot that is
 * its pick's image, options and environment over again, so measuring it could only say
 * `unchanged` against that pick. An entry reads its pixels and fields off the pick (`build_shots`),
 * so the two must be the same, field for field.
 */

/** What an entry reads off its base: each must equal the shot's own. */
const SAME = [
  "tags",
  "diffOptions",
  "ignore",
  "envFingerprint",
  "imageKey",
  "imageSha256",
  "imageSize",
  "metricsKey",
  "flakyPolicy",
  "composition",
  "a11y",
] as const;

type Fields = { [K in (typeof SAME)[number]]?: unknown };

/** A shot as the rule reads it: its key, the fields an entry would take from its base, its own note. */
export type HoldShot = SnapshotKey &
  Omit<Fields, keyof PickedShot> &
  PickedShot & { envFingerprint: string; changeNote?: unknown };

/** What the rule decides with: the build's picks and the bases' fields. */
export type Hold = {
  baselines: Baselines;
  /** Off the default branch, an entry also stands for the shot's result against main. */
  onBranch: boolean;
  /** Keys that are never held: an open flaky shot's, and ones the build holds a row for. */
  excluded: Set<string>;
  /** Each pick's fields, by id. */
  bases: Map<string, Fields & { id: string }>;
};

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The base a shot is held against, or null when it takes a row of its own. Held only when all of
 * these hold: a pick with no undecided change to carry, in the shot's own environment (`baselineFor`
 * keeps it); off the default branch, main's pick is the same shot, so the result against main is
 * `unchanged` too; no open flaky shot under the key and no row of this build; not native, whose
 * stale twins (`markStale`) a row must carry; no change note; and every field an entry reads off
 * its base equal to the shot's.
 */
export function heldBase(shot: HoldShot, hold: Hold): string | null {
  if (NATIVE.some((p) => p === shot.platform) || (shot.changeNote ?? null) !== null) return null;
  const picked = pickHeld(shot, hold);
  if (!picked) return null;
  const base = hold.bases.get(picked);
  // Its result is the same-bytes one, sized from the base (`build_shots`): an unsized base takes a row.
  if (!base || base.imageSize == null || SAME.some((f) => !same(base[f], shot[f]))) return null;
  return picked;
}

/** The id of the shot's pick when the pick allows an entry: the first half of `heldBase`. */
function pickHeld(shot: HoldShot, hold: Hold): string | null {
  const key = snapshotKeyOf(shot);
  if (hold.excluded.has(key)) return null;
  const picked = hold.baselines.byKey.get(key);
  if (!picked || picked.carry !== null || baselineFor(hold.baselines, shot) !== picked) return null;
  if (hold.onBranch && hold.baselines.main.get(key)?.id !== picked.shot.id) return null;
  return picked.shot.id;
}

/** The entry of `buildId` under `key`. */
export const entryKeyed = (buildId: string, key: SnapshotKey) =>
  and(
    eq(unchangedShots.buildId, buildId),
    eq(unchangedShots.name, key.name),
    eq(unchangedShots.platform, key.platform),
    eq(unchangedShots.browser, key.browser),
    eq(unchangedShots.viewport, key.viewport),
    eq(unchangedShots.theme, key.theme),
  );

/** Whether the build holds a row under the key of an `unchanged_shots` entry. */
export const hasRow = (db: Db) =>
  exists(
    db
      .select({ one: sql`1` })
      .from(snapshots)
      .where(
        and(
          eq(snapshots.buildId, unchangedShots.buildId),
          eq(snapshots.name, unchangedShots.name),
          eq(snapshots.platform, unchangedShots.platform),
          eq(snapshots.browser, unchangedShots.browser),
          eq(snapshots.viewport, unchangedShots.viewport),
          eq(snapshots.theme, unchangedShots.theme),
        ),
      ),
  );

/**
 * Delete the entries of `buildId` whose keys it also holds rows for. Run after a batch writes its
 * rows, as a PUT does after its own: an entry written meanwhile is dropped here, and one written
 * after finds the row and is not written (`putHeldSnapshots`).
 */
export const dropTaken = (db: Db, buildId: string) =>
  db.delete(unchangedShots).where(and(eq(unchangedShots.buildId, buildId), hasRow(db)));

/** How the build's shots are held: on which branch, and with the pick its finalise makes. */
export async function holdsFor(
  db: Db,
  build: Build,
): Promise<{ onBranch: boolean; ci: boolean; options: PickOptions } | null> {
  const [project] = await db
    .select({ defaultBranch: effectiveDefaultBranch(), diffLocation: projects.diffLocation })
    .from(projects)
    .leftJoin(parentProjects, parentJoin)
    .where(eq(projects.id, build.projectId));
  if (!project) return null;
  const ci = project.diffLocation === "ci";
  return {
    onBranch: build.branch !== project.defaultBranch,
    ci,
    options: pickOptions(build, ci),
  };
}

/** The keys of the project's open flaky shots. */
async function openFlakeKeys(db: Db, projectId: string): Promise<string[]> {
  const open = await db
    .select({
      name: flakes.name,
      platform: flakes.platform,
      browser: flakes.browser,
      viewport: flakes.viewport,
      theme: flakes.theme,
    })
    .from(flakes)
    .where(and(eq(flakes.projectId, projectId), eq(flakes.status, "open")));
  return open.map(snapshotKeyOf);
}

/**
 * The fields of the picks of `keys`, read by id. For a `ci` project, less the picks the server
 * measured while the project still diffed there: an entry would show their resolved options and
 * review-UI boxes as its own, and a CI result is measured with the config alone.
 */
async function basesOf(db: Db, baselines: Baselines, keys: Set<string>, ci: boolean) {
  const ids = [...keys].flatMap((key) => baselines.byKey.get(key)?.shot.id ?? []);
  const rows = await inChunks(ids, 0, (part) =>
    db
      .select({
        id: snapshots.id,
        ...Object.fromEntries(SAME.map((f) => [f, snapshots[f]])),
      })
      .from(snapshots)
      .where(and(inArray(snapshots.id, part), ci ? isNull(snapshots.resolvedDiff) : undefined)),
  );
  return new Map(rows.map((row) => [row.id, row]));
}

/** `Hold` for shots under `keys`, given the picks; `ownRows` are keys the build holds a row for. */
export async function holdOf(
  db: Db,
  build: Build,
  {
    baselines,
    onBranch,
    ci,
    keys,
    ownRows,
  }: Omit<Hold, "excluded" | "bases"> & {
    ci: boolean;
    keys: Set<string>;
    ownRows: string[];
  },
): Promise<Hold> {
  const excluded = new Set([...(await openFlakeKeys(db, build.projectId)), ...ownRows]);
  return { baselines, onBranch, excluded, bases: await basesOf(db, baselines, keys, ci) };
}

/** The keys this build holds as rows, among shots named `names`. */
export async function rowKeys(db: Db, buildId: string, names: string[]): Promise<string[]> {
  const rows = await inChunks(names, 1, (part) =>
    db
      .select(shotKey(snapshots))
      .from(snapshots)
      .where(and(eq(snapshots.buildId, buildId), inArray(snapshots.name, part))),
  );
  return rows.map(snapshotKeyOf);
}

/**
 * For shots sent to an uploading build: the base each held one is held against, by key.
 */
export async function holdsOfSent(db: Db, build: Build, shots: Map<string, HoldShot>) {
  const none = { held: new Map<string, string>(), onBranch: false };
  const holds = shots.size > 0 ? await holdsFor(db, build) : null;
  if (!holds) return none;
  const keys = new Set(shots.keys());
  const ownRows = await rowKeys(db, build.id, [...new Set([...shots.values()].map((s) => s.name))]);
  const baselines = await selectBaselines(db, build, keys, holds.options);
  const hold = await holdOf(db, build, {
    baselines,
    onBranch: holds.onBranch,
    ci: holds.ci,
    keys,
    ownRows,
  });
  const held = new Map<string, string>();
  for (const [key, shot] of shots) {
    const base = heldBase(shot, hold);
    if (base) held.set(key, base);
  }
  return { held, onBranch: holds.onBranch };
}
