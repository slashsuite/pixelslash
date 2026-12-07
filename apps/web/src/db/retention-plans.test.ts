import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { type Ctx, context, sha, uploadLegacy as upload } from "#/diff/test-builds";
import { shot } from "#/diff/test-shots";
import { DAY_MS } from "#/lib/retention";
import { type PlanLimits, plansOf } from "#/lib/plans";
import { orgBlobs, orgSweepBlobs } from "#/storage/blobs";
import type { Build } from "./builds";
import { planRetentionWindows } from "./org-plans";
import { sweepRetention } from "./retention";
import { builds, orgs } from "./schema";

/** A branch window per org from its plan (made-up numbers; the real ones are a secret). */

const NOW = new Date("2026-12-05T12:00:00Z");
const PLANS = plansOf(
  JSON.stringify({
    short: { retentionDays: 7 },
    long: { retentionDays: 60 },
    zero: { retentionDays: 0 },
    none: { buildsPerDay: 5 },
  } satisfies Record<string, PlanLimits>),
).plans;

async function age(ctx: Ctx, build: Build, days: number): Promise<void> {
  await ctx.db
    .update(builds)
    .set({ createdAt: new Date(NOW.getTime() - days * DAY_MS) })
    .where(eq(builds.id, build.id));
}

const setPlan = (ctx: Ctx, orgId: string, plan: string | null) =>
  ctx.db.update(orgs).set({ plan }).where(eq(orgs.id, orgId));

/** The second org of the fixture, as an upload context. */
const otherOf = (ctx: Ctx): Ctx => ({
  ...ctx,
  projectId: ctx.other.project.id,
  orgId: ctx.other.org.id,
  scoped: orgBlobs(ctx.deps.store, ctx.other.org.id),
});

let n = 10;
const branchBuild = (ctx: Ctx, branch = "feature") =>
  upload(ctx, { branch, commit: sha(n++), shots: [{ png: shot({}) }] });

async function sweep(ctx: Ctx, windows: { days?: number; mainDays?: number }) {
  const { plan } = await sweepRetention(ctx.db, (orgId) => orgSweepBlobs(ctx.blobs.store, orgId), {
    ...windows,
    orgDays: await planRetentionWindows(ctx.db, PLANS),
    now: NOW,
    dryRun: true,
  });
  return plan.expired.map((b) => b.id).toSorted();
}

describe("the sweep follows each org's plan window", () => {
  test("a shorter plan window takes a build the global window keeps for an org with no plan", async () => {
    const ctx = await context();
    const other = otherOf(ctx);
    await setPlan(ctx, ctx.orgId, "short");
    const mine = await branchBuild(ctx);
    const theirs = await branchBuild(other);
    await age(ctx, mine, 10);
    await age(ctx, theirs, 10);
    expect(await sweep(ctx, { days: 14 })).toEqual([mine.id]);
  });

  test("a longer plan window keeps a build the global window would take", async () => {
    const ctx = await context();
    const other = otherOf(ctx);
    await setPlan(ctx, ctx.orgId, "long");
    const mine = await branchBuild(ctx);
    const theirs = await branchBuild(other);
    await age(ctx, mine, 30);
    await age(ctx, theirs, 30);
    expect(await sweep(ctx, { days: 14 })).toEqual([theirs.id]);
  });

  test("with the global windows unset, a plan window still sweeps, and only its org", async () => {
    const ctx = await context();
    const other = otherOf(ctx);
    await setPlan(ctx, ctx.orgId, "short");
    const mine = await branchBuild(ctx);
    const theirs = await branchBuild(other);
    await age(ctx, mine, 400);
    await age(ctx, theirs, 400);
    expect(await sweep(ctx, {})).toEqual([mine.id]);
  });

  test.each([null, "unknown", "none", "zero"])("plan %j keeps the global window", async (plan) => {
    const ctx = await context();
    await setPlan(ctx, ctx.orgId, plan);
    const fresh = await branchBuild(ctx);
    const old = await branchBuild(ctx);
    await age(ctx, fresh, 10);
    await age(ctx, old, 20);
    expect(await planRetentionWindows(ctx.db, PLANS)).toEqual(new Map());
    expect(await sweep(ctx, { days: 14 })).toEqual([old.id]);
    expect(await sweep(ctx, {})).toEqual([]);
  });

  test("a default-branch build is judged by the main window alone, whatever the plan", async () => {
    const ctx = await context();
    await setPlan(ctx, ctx.orgId, "short");
    const first = await branchBuild(ctx, "main");
    await branchBuild(ctx, "main");
    await age(ctx, first, 8);
    // Past the plan's 7 days, inside the main window's 9, and with no main window at all.
    expect(await sweep(ctx, {})).toEqual([]);
    expect(await sweep(ctx, { mainDays: 9 })).toEqual([]);
  });

  test("a deleted org's old build is left by other orgs' plan windows and taken by the global one", async () => {
    const ctx = await context();
    const other = otherOf(ctx);
    await setPlan(ctx, ctx.orgId, "short");
    await setPlan(ctx, other.orgId, "short");
    const deleted = await branchBuild(ctx);
    const live = await branchBuild(other);
    await age(ctx, deleted, 400);
    await age(ctx, live, 400);
    await ctx.db.update(orgs).set({ deletedAt: NOW }).where(eq(orgs.id, ctx.orgId));
    expect(await sweep(ctx, {})).toEqual([live.id]);
    expect(await sweep(ctx, { days: 14 })).toEqual([deleted.id, live.id].toSorted());
  });
});
