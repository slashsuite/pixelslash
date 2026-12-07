import { isNotFound } from "@tanstack/react-router";
import { eq } from "drizzle-orm";
import { describe, expect, test, vi } from "vitest";
import { createOrg } from "#/db/orgs";
import { orgs } from "#/db/schema";
import { signInGithubUser } from "#/db/users";
import { plansOf } from "#/lib/plans";
import { testDb } from "#/test/store";
import { type PlanContext, PlanRefused, operatorPlans, saveOrgPlan } from "./plan-fns";

vi.mock("#/server/env", () => import("#/test/render").then((m) => m.serverEnv));
vi.mock("#/server/session", () => import("#/test/render").then((m) => m.serverSession));

/* Made-up plans: the real names and limits are a deployment secret, never in the repo. */
const ctx: PlanContext = {
  adminLogins: "operator",
  plans: plansOf('{"fixture-small": {"shotsPerBuild": 5}, "fixture-large": {}}').plans,
  now: new Date("2026-12-15T12:00:00Z"),
};

async function world() {
  const db = testDb();
  const operator = await signInGithubUser(db, {
    githubId: 1,
    login: "operator",
    name: null,
    avatarUrl: null,
  });
  const owner = await signInGithubUser(db, {
    githubId: 2,
    login: "owner",
    name: null,
    avatarUrl: null,
  });
  const org = await createOrg(db, owner.id, "Acme");
  const planOf = async () =>
    (await db.select({ plan: orgs.plan }).from(orgs).where(eq(orgs.id, org.id)))[0]?.plan;
  return { db, operator, owner, orgId: org.id, planOf };
}

type World = Awaited<ReturnType<typeof world>>;

const refusal = (work: Promise<unknown>) =>
  work.then(
    () => "resolved",
    (e: unknown) => e,
  );

describe("the operator's plans", () => {
  test.each([
    ["signed out", () => null],
    ["an org's own owner", (w: World) => w.owner],
  ])("%s gets the 404 for the list and a save", async (_, who) => {
    const w = await world();
    const { db, orgId } = w;
    const user = who(w);
    expect(isNotFound(await refusal(operatorPlans(db, user, ctx)))).toBe(true);
    expect(
      isNotFound(await refusal(saveOrgPlan(db, user, { orgId, plan: "fixture-small" }, ctx))),
    ).toBe(true);
  });

  test("with no admin list, nobody gets the section", async () => {
    const { db, operator } = await world();
    expect(
      isNotFound(await refusal(operatorPlans(db, operator, { ...ctx, adminLogins: undefined }))),
    ).toBe(true);
  });

  test("an operator sets a plan and clears it, and each is stored", async () => {
    const { db, operator, orgId, planOf } = await world();
    expect(await planOf()).toBeNull();

    await saveOrgPlan(db, operator, { orgId, plan: "fixture-small" }, ctx);
    expect(await planOf()).toBe("fixture-small");
    const listed = await operatorPlans(db, operator, ctx);
    expect(listed.names).toEqual(["fixture-large", "fixture-small"]);
    expect(listed.monthStart).toBe("2026-12-01T00:00:00.000Z");
    expect(listed.orgs).toEqual([
      {
        id: orgId,
        name: "Acme",
        plan: { kind: "known", name: "fixture-small" },
        usage: { builds: 0, shots: 0, changedShots: 0 },
      },
    ]);

    await saveOrgPlan(db, operator, { orgId, plan: "" }, ctx);
    expect(await planOf()).toBeNull();
  });

  test.each([
    ["a plan that is a number", { plan: 5 }],
    ["no orgId", { orgId: undefined }],
  ])(
    "a malformed save (%s) is refused to an operator, and a 404 to anyone else",
    async (_, bad) => {
      const { db, operator, owner, orgId, planOf } = await world();
      await saveOrgPlan(db, operator, { orgId, plan: "fixture-small" }, ctx);
      const data = { orgId, plan: "fixture-large", ...bad };
      expect(await refusal(saveOrgPlan(db, operator, data, ctx))).toBeInstanceOf(PlanRefused);
      expect(isNotFound(await refusal(saveOrgPlan(db, owner, data, ctx)))).toBe(true);
      expect(await planOf()).toBe("fixture-small");
    },
  );

  test("a name no plan defines is refused, and the stored plan is kept", async () => {
    const { db, operator, orgId, planOf } = await world();
    await saveOrgPlan(db, operator, { orgId, plan: "fixture-small" }, ctx);
    const refused = await refusal(saveOrgPlan(db, operator, { orgId, plan: "fixture-gone" }, ctx));
    expect(refused).toBeInstanceOf(PlanRefused);
    expect(await planOf()).toBe("fixture-small");
  });

  test("a plan the deployment stopped defining shows as unknown", async () => {
    const { db, operator, orgId } = await world();
    await saveOrgPlan(db, operator, { orgId, plan: "fixture-small" }, ctx);
    const listed = await operatorPlans(db, operator, { ...ctx, plans: new Map() });
    expect(listed.orgs[0]?.plan).toEqual({ kind: "unknown", name: "fixture-small" });
  });

  test("a deleted org is not listed and cannot be given a plan", async () => {
    const { db, operator, orgId } = await world();
    await db.update(orgs).set({ deletedAt: new Date() }).where(eq(orgs.id, orgId));
    expect((await operatorPlans(db, operator, ctx)).orgs).toEqual([]);
    expect(isNotFound(await refusal(saveOrgPlan(db, operator, { orgId, plan: null }, ctx)))).toBe(
      true,
    );
  });
});
