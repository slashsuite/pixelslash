import { and, asc, eq, isNull } from "drizzle-orm";
import { type Db, NotFoundError } from "./db";
import { orgs } from "./schema";
import { real } from "./synthetic";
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
