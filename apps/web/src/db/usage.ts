import { type SQL, and, count, eq, gte, lt, ne, sql } from "drizzle-orm";
import type { Db } from "./db";
import { heldShot } from "./markers";
import { builds, orgs, projects, snapshots } from "./schema";
import { real } from "./synthetic";
import { buildShots } from "./schema-unchanged-shots";
import { amongBuilds } from "./unchanged-shots";

/**
 * The usage numbers a bill or a dashboard reads. Smoke orgs never count, and neither does a
 * build still `uploading` (or its shots): an upload that never finalised was not delivered.
 */
export async function usageCounts(db: Db): Promise<{ builds: number; snapshots: number }> {
  const [b] = await db
    .select({ n: count() })
    .from(builds)
    .innerJoin(projects, eq(projects.id, builds.projectId))
    .innerJoin(orgs, eq(orgs.id, projects.orgId))
    .where(and(real(orgs.isSmoke), ne(builds.status, "uploading")));
  const [s] = await db
    .select({ n: count() })
    .from(buildShots)
    .where(
      and(
        amongBuilds(and(real(orgs.isSmoke), ne(builds.status, "uploading"))),
        // A removed marker is written by the diff, not uploaded: it is not a shot to bill for.
        heldShot(buildShots),
      ),
    );
  return { builds: b?.n ?? 0, snapshots: s?.n ?? 0 };
}

/** What one org used in one month: delivered builds, the shots they hold, and the changed ones. */
export type OrgUsage = { builds: number; shots: number; changedShots: number };

export const noUsage = (): OrgUsage => ({ builds: 0, shots: 0, changedShots: 0 });

/** The first instant of `now`'s calendar month in UTC, the month usage is counted by. */
export function monthStartOf(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** The first instant of the UTC month after the one from `start`. */
export const monthAfter = (start: Date): Date =>
  new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));

/** The first instant of `now`'s day in UTC, the day a plan's builds a day are counted by. */
export function dayStartOf(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** The first instant of the UTC day after the one from `start`. */
export const dayAfter = (start: Date): Date =>
  new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + 1));

/** The delivered builds of real orgs created in the month from `monthStart`, of one org when named. */
const deliveredIn = (monthStart: Date, orgId: string | undefined): SQL | undefined =>
  and(
    real(orgs.isSmoke),
    ne(builds.status, "uploading"),
    gte(builds.createdAt, monthStart),
    lt(builds.createdAt, monthAfter(monthStart)),
    orgId === undefined ? undefined : eq(projects.orgId, orgId),
  );

/**
 * Each org's usage in the UTC month from `monthStart` (`monthStartOf`), with the exclusions of
 * `usageCounts`: no smoke org, no build still `uploading`, no removed marker. A shot counts as
 * changed when its own diff found a change (`groupOf` is `changed`), so a shot carried from main,
 * `unchanged` here, is not counted again. Two grouped reads whatever the number of orgs; an org
 * with no build that month is absent. Changed shots are summed per build (`changedSum`).
 */
export async function usageByOrg(
  db: Db,
  monthStart: Date,
  orgId?: string,
): Promise<Map<string, OrgUsage>> {
  const where = deliveredIn(monthStart, orgId);
  const perBuild = await db
    .select({ orgId: projects.orgId, n: count(), changed: changedSum })
    .from(builds)
    .innerJoin(projects, eq(projects.id, builds.projectId))
    .innerJoin(orgs, eq(orgs.id, projects.orgId))
    .where(where)
    .groupBy(projects.orgId);
  const perShot = await db
    .select({ orgId: projects.orgId, n: count() })
    .from(buildShots)
    .innerJoin(builds, eq(builds.id, buildShots.buildId))
    .innerJoin(projects, eq(projects.id, builds.projectId))
    .where(and(amongBuilds(where), heldShot(buildShots)))
    .groupBy(projects.orgId);
  const usage = new Map<string, OrgUsage>();
  for (const row of perBuild)
    usage.set(row.orgId, { ...noUsage(), builds: row.n, changedShots: row.changed });
  for (const row of perShot) {
    const held = usage.get(row.orgId) ?? noUsage();
    usage.set(row.orgId, { ...held, shots: row.n });
  }
  return usage;
}

/**
 * The changed shots of the builds summed, one row read per build: the count its run stored
 * (`builds.changed_shots`). A build with none (decided before the column, or not yet decided)
 * counts its own changed shots. Only `snapshots` is read for them: a shot held in
 * `unchanged_shots` is unchanged by definition.
 */
const changedSum =
  sql<number>`coalesce(sum(coalesce(${builds.changedShots}, (select count(*) from ${snapshots} where ${snapshots.buildId} = ${builds.id} and ${snapshots.diffStatus} = 'changed'))), 0)`.mapWith(
    Number,
  );

/** Each org's changed shots in the UTC month from `monthStart`, under `usageByOrg`'s exclusions. */
export async function changedShotsIn(
  db: Db,
  monthStart: Date,
  orgId?: string,
): Promise<Map<string, number>> {
  const rows = await db
    .select({ orgId: projects.orgId, n: changedSum })
    .from(builds)
    .innerJoin(projects, eq(projects.id, builds.projectId))
    .innerJoin(orgs, eq(orgs.id, projects.orgId))
    .where(deliveredIn(monthStart, orgId))
    .groupBy(projects.orgId);
  return new Map(rows.map((row) => [row.orgId, row.n]));
}

/** One org's usage in the UTC month from `monthStart`: `usageByOrg` for that org alone. */
export async function usageForOrg(db: Db, orgId: string, monthStart: Date): Promise<OrgUsage> {
  return (await usageByOrg(db, monthStart, orgId)).get(orgId) ?? noUsage();
}
