import { and, count, eq, gte } from "drizzle-orm";
import { type PlanLimits, type Plans, planLimits } from "#/lib/plans";
import type { Db } from "./db";
import { builds, orgs, projects } from "./schema";
import { changedShotsIn, dayAfter, dayStartOf, monthAfter, monthStartOf } from "./usage";

/**
 * A plan's limit reached: the build is refused, in words the customer acts on. The message names
 * the limit, its value, the count that reached it and when the count starts again; never the plan.
 */
export class PlanLimitError extends Error {
  static readonly CODE = "plan_limit";
  readonly code = PlanLimitError.CODE;
  constructor(message: string) {
    super(message);
    this.name = "PlanLimitError";
  }
}

/** `2027-01-01 00:00 UTC`: when a count starts again. */
const utc = (at: Date): string => `${at.toISOString().slice(0, 10)} 00:00 UTC`;

/**
 * The limits of the org's plan. A deployment that defines no plans reads nothing; an org with no
 * plan, or one the deployment does not define, has none (`planLimits`).
 */
export async function orgLimits(db: Db, plans: Plans, orgId: string): Promise<PlanLimits> {
  if (plans.size === 0) return {};
  const [org] = await db.select({ plan: orgs.plan }).from(orgs).where(eq(orgs.id, orgId));
  return planLimits(plans, org?.plan ?? null);
}

/** Every build the org opened from `since`, whatever became of it: each one was a build started. */
export async function buildsSince(db: Db, orgId: string, since: Date): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(builds)
    .innerJoin(projects, eq(projects.id, builds.projectId))
    .where(and(eq(projects.orgId, orgId), gte(builds.createdAt, since)));
  return row?.n ?? 0;
}

/**
 * Refuse a new build when the org has reached its builds a day (UTC) or its changed shots a month
 * (UTC). A limit the plan leaves out is not counted. The month's changed shots are those of its
 * finished builds, so a build still being diffed adds to the count once it is done. The count and the
 * new build are not one write, so builds started at the same moment can pass the daily limit by a few:
 * accepted.
 */
export async function refuseOverPlan(
  db: Db,
  limits: PlanLimits,
  orgId: string,
  now = new Date(),
): Promise<void> {
  const { buildsPerDay, changedShotsPerMonth } = limits;
  if (buildsPerDay !== undefined) {
    const day = dayStartOf(now);
    const started = await buildsSince(db, orgId, day);
    if (started >= buildsPerDay)
      throw new PlanLimitError(
        `this organisation has started ${started} builds today, and its plan allows ${buildsPerDay} builds a day (UTC); new builds are taken again from ${utc(dayAfter(day))}`,
      );
  }
  if (changedShotsPerMonth !== undefined) {
    const month = monthStartOf(now);
    const changed = (await changedShotsIn(db, month, orgId)).get(orgId) ?? 0;
    if (changed >= changedShotsPerMonth)
      throw new PlanLimitError(
        `this organisation's builds have found ${changed} changed shots this month, and its plan allows ${changedShotsPerMonth} changed shots a month (UTC); new builds are taken again from ${utc(monthAfter(month))}`,
      );
  }
}

/** Refuse to close a build that holds more shots than its plan allows in one build. */
export function refuseShotsOverPlan(held: number, shotsPerBuild: number | undefined): void {
  if (shotsPerBuild !== undefined && held > shotsPerBuild)
    throw new PlanLimitError(
      `this build holds ${held} shots, and its organisation's plan allows ${shotsPerBuild} shots per build; send the shots in builds of at most ${shotsPerBuild}`,
    );
}
