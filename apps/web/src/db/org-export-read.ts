import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { MAX_PARAMS, inChunks } from "./chunks";
import type { Db } from "./db";
import type { ExportPerson } from "./org-export-types";
import { builds, flakes, snapshots, users } from "./schema";
import { diffOverrides, ignoreBoxes } from "./schema-overrides";
import { unchangedShots } from "./schema-unchanged-shots";

/*
 * The reads of an org export (`org-export.ts`). Every table is read in bulk across the org's
 * projects, builds and people, so the statement count grows with the org's size in groups, never
 * once per project or build. Shots are read from `snapshots` and `unchanged_shots` apart, not
 * through the `build_shots` view.
 */

/** The projects' config and flakes, each table in one read per chunk of projects. */
export async function readSettings(db: Db, projectIds: string[]) {
  const inProjects = <R>(read: (part: string[]) => Promise<R[]>) => inChunks(projectIds, 0, read);
  const overrideRows = await inProjects((part) =>
    db.select().from(diffOverrides).where(inArray(diffOverrides.projectId, part)),
  );
  const boxRows = await inProjects((part) =>
    db
      .select()
      .from(ignoreBoxes)
      .where(and(inArray(ignoreBoxes.projectId, part), isNull(ignoreBoxes.clearedAt))),
  );
  const flakeRows = await inProjects((part) =>
    db.select().from(flakes).where(inArray(flakes.projectId, part)),
  );
  return { overrideRows, boxRows, flakeRows };
}

/** A build to export, and how many shots it holds. */
export type PlannedBuild = { id: string; projectId: string; shots: number };

/** Every build of the projects, oldest first within its project: ids and counts, not the rows. */
export function planBuilds(db: Db, projectIds: string[]): Promise<PlannedBuild[]> {
  const rows = db.$count(snapshots, eq(snapshots.buildId, builds.id));
  const unchanged = db.$count(unchangedShots, eq(unchangedShots.buildId, builds.id));
  return inChunks(projectIds, 0, async (part) => {
    const read = await db
      .select({ id: builds.id, projectId: builds.projectId, rows, unchanged })
      .from(builds)
      .where(inArray(builds.projectId, part))
      .orderBy(asc(builds.createdAt), asc(builds.id));
    return read.map(({ id, projectId, ...n }) => ({ id, projectId, shots: n.rows + n.unchanged }));
  });
}

/** The most shots one group holds, unless a single build has more. */
const GROUP_SHOTS = 10_000;

/**
 * `planned` in groups read and written one at a time, in order and across projects. A group's build
 * ids fit one statement, and its shots fit in memory.
 */
export function groupBuilds<T extends { shots: number }>(planned: readonly T[]): T[][] {
  const groups: T[][] = [];
  let group: T[] = [];
  let shots = 0;
  for (const build of planned) {
    if (group.length === MAX_PARAMS || (group.length > 0 && shots + build.shots > GROUP_SHOTS)) {
      groups.push(group);
      group = [];
      shots = 0;
    }
    group.push(build);
    shots += build.shots;
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

/** One group's build rows, by id. */
export async function readBuilds(db: Db, buildIds: string[]) {
  const rows = await inChunks(buildIds, 0, (part) =>
    db
      .select({
        id: builds.id,
        branch: builds.branch,
        commitSha: builds.commitSha,
        status: builds.status,
        createdAt: builds.createdAt,
        finishedAt: builds.finishedAt,
        decidedAt: builds.decidedAt,
      })
      .from(builds)
      .where(inArray(builds.id, part)),
  );
  return new Map(rows.map((b) => [b.id, b]));
}

const SHOT_KEY = {
  name: snapshots.name,
  platform: snapshots.platform,
  browser: snapshots.browser,
  viewport: snapshots.viewport,
  theme: snapshots.theme,
};

/** One group's shots: their rows and their unchanged entries, a statement each. */
export async function readShots(db: Db, buildIds: string[]) {
  const shotRows = await inChunks(buildIds, 0, (part) =>
    db
      .select({
        id: snapshots.id,
        buildId: snapshots.buildId,
        ...SHOT_KEY,
        diffStatus: snapshots.diffStatus,
        baselineSnapshotId: snapshots.baselineSnapshotId,
        reviewState: snapshots.reviewState,
        reviewedBy: snapshots.reviewedBy,
        reviewedAt: snapshots.reviewedAt,
      })
      .from(snapshots)
      .where(inArray(snapshots.buildId, part)),
  );
  const unchangedRows = await inChunks(buildIds, 0, (part) =>
    db
      .select({
        buildId: unchangedShots.buildId,
        name: unchangedShots.name,
        platform: unchangedShots.platform,
        browser: unchangedShots.browser,
        viewport: unchangedShots.viewport,
        theme: unchangedShots.theme,
        baselineSnapshotId: unchangedShots.baselineSnapshotId,
        reviewState: unchangedShots.reviewState,
        reviewedBy: unchangedShots.reviewedBy,
        reviewedAt: unchangedShots.reviewedAt,
      })
      .from(unchangedShots)
      .where(inArray(unchangedShots.buildId, part)),
  );
  return { shotRows, unchangedRows };
}

/** The users the export names, each read once; one who no longer exists keeps only the id. */
export function peopleReader(db: Db) {
  const people = new Map<string, ExportPerson>();
  return {
    /** Read the users in `ids` not read yet. Call it before naming them. */
    load: async (ids: (string | null)[]): Promise<void> => {
      const unread = ids.filter((id): id is string => id !== null && !people.has(id));
      for (const id of unread) people.set(id, { id, login: null, name: null });
      const rows = await inChunks(unread, 0, (part) =>
        db
          .select({ id: users.id, login: users.login, name: users.name })
          .from(users)
          .where(inArray(users.id, part)),
      );
      for (const user of rows) people.set(user.id, user);
    },
    person: (id: string | null): ExportPerson | null =>
      id === null ? null : (people.get(id) ?? { id, login: null, name: null }),
    login: (id: string): string => people.get(id)?.login ?? id,
  };
}

export type People = ReturnType<typeof peopleReader>;
export type Settings = Awaited<ReturnType<typeof readSettings>>;
