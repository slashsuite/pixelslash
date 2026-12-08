import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { type Waiting, wait, walkChain } from "#/db/approved-earlier";
import type { Build } from "#/db/builds";
import { chunk, inChunks } from "#/db/chunks";
import type { Db } from "#/db/db";
import { maskedMatch, matchColumns } from "#/db/masked-match";
import { builds, snapshots } from "#/db/schema";

type Open = { id: string; baselineSnapshotId: string };

/**
 * The shots whose difference from main someone already accepted. The walk goes back through the
 * branch's earlier shots that were themselves unchanged against theirs (the same pixels, so one
 * decision covers them all) and stops at the first that is accepted. A rejected or changed shot, a
 * masked match (`maskedMatch`) or a shot on another branch ends it undecided. Accepting a carried change accepts its root, which is
 * unchanged against its own baseline, so this reads `reviewState` and not `diffStatus` (the
 * `approvedEarlier` label wants a change).
 */
async function decidedOf(db: Db, build: Build, open: Open[]): Promise<Set<string>> {
  const decided = new Set<string>();
  const waiting: Waiting = new Map();
  for (const shot of open) wait(waiting, shot.baselineSnapshotId, [shot.id]);
  await walkChain(db, build, waiting, {
    settles: (link) => link.reviewState === "accepted",
    passes: (link) =>
      link.reviewState === "pending" && link.diffStatus === "unchanged" && !maskedMatch(link),
    settle: (_link, ids) => {
      for (const id of ids) decided.add(id);
    },
  });
  return decided;
}

const rootShots = alias(snapshots, "root_shot");
const rootBuilds = alias(builds, "root_build");

/**
 * The root each baseline shot's group is decided on: what it carries, or itself (`carry` in the
 * baseline pick). Null when that root is on another branch: its group is not this branch's to join,
 * or one decision would settle main's build and every other branch that shares the shot.
 */
async function rootsOf(db: Db, build: Build, ids: string[]): Promise<Map<string, string | null>> {
  const found = await inChunks(ids, 0, (part) =>
    db
      .select({
        id: snapshots.id,
        carriedFrom: snapshots.carriedFrom,
        // The baseline shot's own branch once retention has deleted the root.
        branch: sql<string>`coalesce(${rootBuilds.branch}, ${builds.branch})`,
      })
      .from(snapshots)
      .innerJoin(builds, eq(builds.id, snapshots.buildId))
      .leftJoin(
        rootShots,
        eq(rootShots.id, sql`coalesce(${snapshots.carriedFrom}, ${snapshots.id})`),
      )
      .leftJoin(rootBuilds, eq(rootBuilds.id, rootShots.buildId))
      .where(inArray(snapshots.id, part)),
  );
  return new Map(
    found.map((row) => [row.id, row.branch === build.branch ? (row.carriedFrom ?? row.id) : null]),
  );
}

/**
 * A branch shot that is unchanged against the branch's previous shot, still differs from main and
 * was never accepted along the way, holds a change that is open (PS-284). Rule 1 compares it with
 * the previous shot only, so an open change the previous build did not carry (a build measured
 * before PS-282 against an unmeasured baseline, one that ended `passed` on it) would vanish from
 * the verdict. It is carried exactly as an identical shot carries a pending one (ob 1712): from
 * the root of its baseline shot's group, so a reviewer decides once for the whole chain. With no
 * root on this branch the shot is its own (`carriedFrom` is its id), and later builds carry from it.
 * A shot that matches its baseline only with the help of that shot's ignore area (`maskedMatch`) is
 * its own root too: no accept before it covers it, and no decision on an earlier change reaches it.
 * The pixel diff is untouched; this reads the result against main (ob 1723) after it is stored.
 */
export async function carryOpenFromMain(db: Db, build: Build): Promise<void> {
  // A masked match with an open shot waits on its own difference from main (`carryOf`): here it has none.
  await db
    .update(snapshots)
    .set({ carriedFrom: null })
    .where(
      and(
        eq(snapshots.buildId, build.id),
        eq(snapshots.reviewState, "pending"),
        eq(snapshots.carriedFrom, snapshots.id),
        eq(snapshots.mainDiffStatus, "unchanged"),
      ),
    );
  const rows = await db
    .select({
      id: snapshots.id,
      baselineSnapshotId: snapshots.baselineSnapshotId,
      ...matchColumns(snapshots),
    })
    .from(snapshots)
    .where(
      and(
        eq(snapshots.buildId, build.id),
        eq(snapshots.diffStatus, "unchanged"),
        eq(snapshots.reviewState, "pending"),
        isNull(snapshots.carriedFrom),
        isNotNull(snapshots.baselineSnapshotId),
        inArray(snapshots.mainDiffStatus, ["changed", "new"]),
      ),
    );
  const byRoot = new Map<string, string[]>();
  const open: Open[] = [];
  for (const row of rows) {
    const { id, baselineSnapshotId } = row;
    if (maskedMatch(row)) byRoot.set(id, [id]);
    else if (baselineSnapshotId !== null) open.push({ id, baselineSnapshotId });
  }
  const decided = await decidedOf(db, build, open);
  const undecided = open.filter((shot) => !decided.has(shot.id));
  const roots = await rootsOf(
    db,
    build,
    undecided.map((shot) => shot.baselineSnapshotId),
  );
  for (const shot of undecided) {
    const found = roots.get(shot.baselineSnapshotId);
    if (found === undefined) continue;
    const root = found ?? shot.id;
    byRoot.set(root, [...(byRoot.get(root) ?? []), shot.id]);
  }
  await inOrder([...byRoot], ([root, ids]) =>
    inOrder(chunk(ids, 1), async (part) => {
      await db.update(snapshots).set({ carriedFrom: root }).where(inArray(snapshots.id, part));
      return true;
    }),
  );
}
