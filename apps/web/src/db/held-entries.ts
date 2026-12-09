import { and, eq, exists, inArray, sql } from "drizzle-orm";
import {
  type Baselines,
  type SnapshotKey,
  type PickedShot,
  baselineFor,
  selectBaselines,
  snapshotKeyOf,
} from "./baselines";
import type { Build } from "./builds";
import { inChunks } from "./chunks";
import type { Db } from "./db";
import { effectiveDefaultBranch, parentJoin, parentProjects } from "./effective";
import { builds, flakes, projects, snapshots } from "./schema";
import { unchangedShots } from "./schema-unchanged-shots";
import { NATIVE } from "./stale";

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

/**
 * Delete the build's entry under `key`, only while the build is uploading: a shot sent again under
 * the key takes a row, and a finalise between a check and this delete leaves the entry be.
 */
export const dropEntry = (db: Db, buildId: string, key: SnapshotKey) =>
  db.delete(unchangedShots).where(
    and(
      entryKeyed(buildId, key),
      exists(
        db
          .select({ one: sql`1` })
          .from(builds)
          .where(and(eq(builds.id, buildId), eq(builds.status, "uploading"))),
      ),
    ),
  );

/** Whether the build's shots may be held at all (a server-diff project), and on which branch. */
export async function holdsFor(db: Db, build: Build): Promise<{ onBranch: boolean } | null> {
  const [project] = await db
    .select({ defaultBranch: effectiveDefaultBranch(), diffLocation: projects.diffLocation })
    .from(projects)
    .leftJoin(parentProjects, parentJoin)
    .where(eq(projects.id, build.projectId));
  // A CI project's results are its CI job's: every shot is a row the job's results land on.
  if (!project || project.diffLocation === "ci") return null;
  return { onBranch: build.branch !== project.defaultBranch };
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

/** The fields of the picks of `keys`, read by id. */
async function basesOf(db: Db, baselines: Baselines, keys: Set<string>) {
  const ids = [...keys].flatMap((key) => baselines.byKey.get(key)?.shot.id ?? []);
  const rows = await inChunks(ids, 0, (part) =>
    db
      .select({
        id: snapshots.id,
        ...Object.fromEntries(SAME.map((f) => [f, snapshots[f]])),
      })
      .from(snapshots)
      .where(inArray(snapshots.id, part)),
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
    keys,
    ownRows,
  }: Omit<Hold, "excluded" | "bases"> & {
    keys: Set<string>;
    ownRows: string[];
  },
): Promise<Hold> {
  const excluded = new Set([...(await openFlakeKeys(db, build.projectId)), ...ownRows]);
  return { baselines, onBranch, excluded, bases: await basesOf(db, baselines, keys) };
}

const columns = (t: typeof snapshots | typeof unchangedShots) => ({
  name: t.name,
  platform: t.platform,
  browser: t.browser,
  viewport: t.viewport,
  theme: t.theme,
});

/** The keys this build holds as rows and as entries, among shots named `names`. */
async function keysHeld(db: Db, buildId: string, names: string[]) {
  const rows = await inChunks(names, 1, (part) =>
    db
      .select(columns(snapshots))
      .from(snapshots)
      .where(and(eq(snapshots.buildId, buildId), inArray(snapshots.name, part))),
  );
  const entries = await inChunks(names, 1, (part) =>
    db
      .select(columns(unchangedShots))
      .from(unchangedShots)
      .where(and(eq(unchangedShots.buildId, buildId), inArray(unchangedShots.name, part))),
  );
  return { rows: rows.map(snapshotKeyOf), entries };
}

/**
 * For shots sent to an uploading build: the base each held one is held against, by key, and the
 * entries the build already holds for keys that now take a row (a key sent again, its shot moved).
 */
export async function holdsOfSent(db: Db, build: Build, shots: Map<string, HoldShot>) {
  const nothing: SnapshotKey[] = [];
  const none = { held: new Map<string, string>(), onBranch: false, dropped: nothing };
  const holds = shots.size > 0 ? await holdsFor(db, build) : null;
  if (!holds) return none;
  const keys = new Set(shots.keys());
  const own = await keysHeld(db, build.id, [...new Set([...shots.values()].map((s) => s.name))]);
  const baselines = await selectBaselines(db, build, keys);
  const hold = await holdOf(db, build, { baselines, ...holds, keys, ownRows: own.rows });
  const held = new Map<string, string>();
  for (const [key, shot] of shots) {
    const base = heldBase(shot, hold);
    if (base) held.set(key, base);
  }
  const dropped = own.entries.filter((e) => {
    const key = snapshotKeyOf(e);
    return keys.has(key) && !held.has(key);
  });
  return { held, onBranch: holds.onBranch, dropped };
}
