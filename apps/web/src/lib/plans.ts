/**
 * Plans: what an org may use. The definitions live outside the repo, in `PIXELSLASH_PLANS`, a JSON
 * object from a plan's name to its limits, set as a secret, so no name or number is committed. An
 * org names its plan in `orgs.plan`; null, or a name not defined here, is no limits. The upload API
 * enforces builds a day, changed shots a month and shots per build (`db/plan-limits.ts`), and
 * `retentionDays`, when above 0, is the org's window for builds off the default branch in the hourly
 * retention sweep and the build page's "expires" text, in place of `PIXELSLASH_RETENTION_DAYS`.
 */

/** One plan's limits, each a whole number; a limit left out is unlimited. */
export type PlanLimits = {
  changedShotsPerMonth?: number;
  shotsPerBuild?: number;
  buildsPerDay?: number;
  retentionDays?: number;
};

/** Every plan by name. Empty is no plans: then every org is unlimited. */
export type Plans = ReadonlyMap<string, PlanLimits>;

const LIMIT_KEYS = [
  "changedShotsPerMonth",
  "shotsPerBuild",
  "buildsPerDay",
  "retentionDays",
] as const satisfies readonly (keyof PlanLimits)[];

const isLimitKey = (key: string): key is (typeof LIMIT_KEYS)[number] =>
  LIMIT_KEYS.some((known) => known === key);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A plan's limits, or why they are not: an unknown key or a limit that is not a whole number. */
function limitsOf(name: string, raw: unknown): PlanLimits | string {
  if (!isObject(raw)) return `plan "${name}" is not an object`;
  const limits: PlanLimits = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isLimitKey(key)) return `plan "${name}" has an unknown limit "${key}"`;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
      return `plan "${name}": ${key} is not a whole number`;
    limits[key] = value;
  }
  return limits;
}

/** The parsed plans, and why the value was set aside when it was (null when unset or valid). */
export type ParsedPlans = { plans: Plans; problem: string | null };

const NONE: Plans = new Map();

/**
 * `PIXELSLASH_PLANS` as plans. Unset or empty is no plans. A value that is not a JSON object, or
 * holds any plan that is not valid, is no plans too, with the problem named: a typo never becomes a
 * limit, and a request never fails on it.
 */
export function plansOf(raw: string | undefined): ParsedPlans {
  if (raw === undefined || raw.trim() === "") return { plans: NONE, problem: null };
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { plans: NONE, problem: "PIXELSLASH_PLANS is not JSON" };
  }
  if (!isObject(json)) return { plans: NONE, problem: "PIXELSLASH_PLANS is not a JSON object" };
  const plans = new Map<string, PlanLimits>();
  for (const [name, value] of Object.entries(json)) {
    const limits = limitsOf(name, value);
    if (typeof limits === "string") return { plans: NONE, problem: `PIXELSLASH_PLANS: ${limits}` };
    plans.set(name, limits);
  }
  return { plans, problem: null };
}

/** An org's limits: its plan's, or none (unlimited) for no plan or a name `plans` does not define. */
export function planLimits(plans: Plans, plan: string | null): PlanLimits {
  return (plan === null ? undefined : plans.get(plan)) ?? {};
}

/**
 * The org's branch retention window from its plan, or undefined to keep the global one: no plan, an
 * unknown name, no `retentionDays`, or 0 (never a window, as in `retentionDaysOf`).
 */
export function planRetentionDays(plans: Plans, plan: string | null): number | undefined {
  const days = planLimits(plans, plan).retentionDays;
  return days !== undefined && days > 0 ? days : undefined;
}

/** How the operator page reads an org's plan: none, a defined one, or a name no plan matches. */
export type PlanState =
  | { kind: "none" }
  | { kind: "known"; name: string }
  | { kind: "unknown"; name: string };

export function planStateOf(plans: Plans, plan: string | null): PlanState {
  if (plan === null) return { kind: "none" };
  return plans.has(plan) ? { kind: "known", name: plan } : { kind: "unknown", name: plan };
}
