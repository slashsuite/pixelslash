import { type SQL, and, count, eq, gte, lt, ne, sql } from "drizzle-orm";
import type { Db } from "./db";
import { heldShot } from "./markers";
import { builds, orgs, projects } from "./schema";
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

const monthAfter = (start: Date): Date =>
  new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));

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
 * with no build that month is absent. Counted on read: no row is written per build for it.
 */
export async function usageByOrg(
  db: Db,
  monthStart: Date,
  orgId?: string,
): Promise<Map<string, OrgUsage>> {
  const where = deliveredIn(monthStart, orgId);
  const perBuild = await db
    .select({ orgId: projects.orgId, n: count() })
    .from(builds)
    .innerJoin(projects, eq(projects.id, builds.projectId))
    .innerJoin(orgs, eq(orgs.id, projects.orgId))
    .where(where)
    .groupBy(projects.orgId);
  const perShot = await db
    .select({
      orgId: projects.orgId,
      n: count(),
      changed: count(sql`case when ${buildShots.diffStatus} = 'changed' then 1 end`),
    })
    .from(buildShots)
    .innerJoin(builds, eq(builds.id, buildShots.buildId))
    .innerJoin(projects, eq(projects.id, builds.projectId))
    .where(and(amongBuilds(where), heldShot(buildShots)))
    .groupBy(projects.orgId);
  const usage = new Map<string, OrgUsage>();
  for (const row of perBuild) usage.set(row.orgId, { ...noUsage(), builds: row.n });
  for (const row of perShot) {
    const held = usage.get(row.orgId) ?? noUsage();
    usage.set(row.orgId, { ...held, shots: row.n, changedShots: row.changed });
  }
  return usage;
}

/** One org's usage in the UTC month from `monthStart`: `usageByOrg` for that org alone. */
export async function usageForOrg(db: Db, orgId: string, monthStart: Date): Promise<OrgUsage> {
  return (await usageByOrg(db, monthStart, orgId)).get(orgId) ?? noUsage();
}
