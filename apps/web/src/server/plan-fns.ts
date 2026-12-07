import { notFound } from "@tanstack/react-router";
import { createServerFn, createServerOnlyFn } from "@tanstack/react-start";
import { setResponseStatus } from "@tanstack/react-start/server";
import type { Db } from "#/db/db";
import { orgPlanRows, setOrgPlan } from "#/db/org-plans";
import { type OrgUsage, monthStartOf } from "#/db/usage";
import type { User } from "#/db/users";
import { isAdmin } from "#/lib/admin-access";
import { type PlanState, type Plans, planStateOf } from "#/lib/plans";
import { adminLogins, database, plans } from "./env";
import { field, or404 } from "./input";
import { viewer } from "./session";

/*
 * The operator's plans section on `/_admin`: each org's plan and its usage this month. Guarded as
 * `getOperatorHealth` is, so anyone not on `PIXELSLASH_ADMIN_LOGINS` gets the router's 404. Each
 * server fn wraps a plain function of the store, the viewer and the input, which tests call.
 */

/** What the plain functions read from the deployment, passed in so a test can name its own. */
export type PlanContext = { adminLogins: string | undefined; plans: Plans; now: Date };

const deployment = (): PlanContext => ({
  adminLogins: adminLogins(),
  plans: plans(),
  now: new Date(),
});

/** One org as the section shows it. */
export type OperatorPlanRow = { id: string; name: string; plan: PlanState; usage: OrgUsage };

/** The section: the plan names an org may be given, and every live real org. */
export type OperatorPlans = { names: string[]; monthStart: string; orgs: OperatorPlanRow[] };

export async function operatorPlans(
  db: Db,
  user: User | null,
  ctx: PlanContext,
): Promise<OperatorPlans> {
  if (!isAdmin(user, ctx.adminLogins)) throw notFound();
  const monthStart = monthStartOf(ctx.now);
  const rows = await orgPlanRows(db, monthStart);
  return {
    names: [...ctx.plans.keys()].toSorted(),
    monthStart: monthStart.toISOString(),
    orgs: rows.map((r) => ({
      id: r.id,
      name: r.name,
      plan: planStateOf(ctx.plans, r.plan),
      usage: r.usage,
    })),
  };
}

export const getOperatorPlans = createServerFn().handler(async () =>
  operatorPlans(database(), await viewer(), deployment()),
);

/** A malformed save, or a plan name no plan defines: a 400, and nothing is stored. */
export class PlanRefused extends Error {}

type OrgPlanInput = { orgId: string; plan: string | null };

function orgPlanInput(d: unknown): OrgPlanInput {
  const plan: unknown = typeof d === "object" && d !== null ? Reflect.get(d, "plan") : null;
  if (plan !== null && typeof plan !== "string") throw new PlanRefused("plan is a name or null");
  try {
    return { orgId: field(d, "orgId"), plan: plan === "" ? null : plan };
  } catch (error) {
    throw new PlanRefused("orgId is required", { cause: error });
  }
}

/**
 * Sets an org's plan to a defined name, or clears it with null. `input` is the request's body as it
 * came, read only once the viewer is known to be an operator: anyone else gets the 404 whatever they send.
 */
export async function saveOrgPlan(
  db: Db,
  user: User | null,
  input: unknown,
  ctx: PlanContext,
): Promise<void> {
  if (!isAdmin(user, ctx.adminLogins)) throw notFound();
  const data = orgPlanInput(input);
  if (data.plan !== null && !ctx.plans.has(data.plan))
    throw new PlanRefused(`No plan is named "${data.plan}"`);
  await or404(setOrgPlan(db, data.orgId, data.plan));
}

/** Runs only in a server fn's handler; the client build drops it. */
const badRequest = createServerOnlyFn(() => setResponseStatus(400));

export const saveOperatorOrgPlan = createServerFn({ method: "POST" })
  // Types the client's call and checks nothing: `saveOrgPlan` reads the body after its admin check.
  .validator((d: OrgPlanInput) => d)
  .handler(async ({ data }) => {
    try {
      await saveOrgPlan(database(), await viewer(), data, deployment());
    } catch (error) {
      if (!(error instanceof PlanRefused)) throw error;
      badRequest();
      throw new Error(error.message, { cause: error });
    }
  });
