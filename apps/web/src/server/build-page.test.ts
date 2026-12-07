import { eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { builds, orgs, users } from "#/db/schema";
import { context, sha, upload } from "#/diff/test-builds";
import { shot } from "#/diff/test-shots";
import { plansOf } from "#/lib/plans";
import { DAY_MS } from "#/lib/retention";
import { must } from "#/test/must";
import { buildPageFor } from "./build-page";

/** The build page's "expires" text, from the org's window (made-up numbers; the real ones are a secret). */

vi.mock("#/server/env", () => ({
  imageSigningSecret: () => "test-signing-secret",
  plans: () => plansOf(JSON.stringify({ short: { retentionDays: 7 } })).plans,
  retentionDays: () => 30,
}));

test("the build page's expiry is the org's plan window, else the global one, and null on the default branch", async () => {
  const ctx = await context();
  const user = must((await ctx.db.select().from(users).where(eq(users.id, ctx.userId)))[0]);
  const twoDaysOld = async (branch: string, n: number) => {
    const build = await upload(ctx, { branch, commit: sha(n), shots: [{ png: shot() }] });
    // An hour short of two days, so the test's own run time cannot move the rounded count.
    const createdAt = new Date(Date.now() - 2 * DAY_MS + DAY_MS / 24);
    await ctx.db.update(builds).set({ createdAt }).where(eq(builds.id, build.id));
    return build.id;
  };
  const main = await twoDaysOld("main", 1);
  const feature = await twoDaysOld("feature", 2);
  const expiry = async (buildId: string) =>
    (await buildPageFor(ctx.db, user, { projectId: ctx.projectId, buildId })).expiry;

  expect(await expiry(feature)).toBe("expires in 29 days");
  await ctx.db.update(orgs).set({ plan: "short" }).where(eq(orgs.id, ctx.orgId));
  expect(await expiry(feature)).toBe("expires in 6 days");
  expect(await expiry(main)).toBeNull();
});
