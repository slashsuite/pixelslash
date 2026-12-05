import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import { type Db, NotFoundError } from "./db";
import { orgs } from "./schema";
import { real } from "./synthetic";
import { type Plans, planRetentionDays } from "#/lib/plans";
import { type OrgUsage, noUsage, usageByOrg } from "./usage";

/** An org as the operator's plans section lists it: its plan as stored, and its usage this month. */
export type OrgPlanRow = { id: string; name: string; plan: string | null; usage: OrgUsage };

/**
 * Every live real org (not deleted, not smoke), by name, with its plan and its usage in the month
 * from `monthStart`. Three reads whatever the number of orgs: the orgs, then `usageByOrg`'s two.
 */
export async function orgPlanRows(db: Db, monthStart: Date): Promise<OrgPlanRow[]> {
  const live = await db
    .select({ id: orgs.id, name: orgs.name, plan: orgs.plan })
    .from(orgs)
    .where(and(real(orgs.isSmoke), isNull(orgs.deletedAt)))
    .orderBy(asc(orgs.name), asc(orgs.id));
  const usage = await usageByOrg(db, monthStart);
  return live.map(({ id, name, plan }) => ({ id, name, plan, usage: usage.get(id) ?? noUsage() }));
}

/** Sets or (null) clears a live real org's plan. The caller checks the name against the plans. */
export async function setOrgPlan(db: Db, orgId: string, plan: string | null): Promise<void> {
  const changed = await db
    .update(orgs)
    .set({ plan })
    .where(and(eq(orgs.id, orgId), real(orgs.isSmoke), isNull(orgs.deletedAt)))
    .returning({ id: orgs.id });
  if (changed.length === 0) throw new NotFoundError("org");
}

/**
 * Each live org whose plan sets a branch retention window, to that window in days (the sweep's
 * `orgDays`). One read of the orgs with a plan; a deleted org is the purge's, not the sweep's.
 */
export async function planRetentionWindows(db: Db, plans: Plans): Promise<Map<string, number>> {
  const rows = await db
    .select({ id: orgs.id, plan: orgs.plan })
    .from(orgs)
    .where(and(isNotNull(orgs.plan), isNull(orgs.deletedAt)));
  const windows = new Map<string, number>();
  for (const row of rows) {
    const days = planRetentionDays(plans, row.plan);
    if (days !== undefined) windows.set(row.id, days);
  }
  return windows;
}

/** The branch retention window of one org: its plan's when it sets one, else `fallback`. */
export async function orgRetentionDays(
  db: Db,
  plans: Plans,
  orgId: string,
  fallback: number | undefined,
): Promise<number | undefined> {
  const [row] = await db.select({ plan: orgs.plan }).from(orgs).where(eq(orgs.id, orgId));
  return planRetentionDays(plans, row?.plan ?? null) ?? fallback;
}
