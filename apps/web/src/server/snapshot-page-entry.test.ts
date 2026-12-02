import { eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { call } from "#/api/test-support";
import { users } from "#/db/schema";
import { issueUserToken } from "#/db/tokens";
import { materialise } from "#/db/unchanged-shots";
import { collapse, mainThenFeature } from "#/db/unchanged-shots-kit";
import { must } from "#/test/must";
import { snapshotPageFor } from "./snapshot-page";

/** A link to an entry's id still opens its shot once the entry has become a row of its own. */

const held = vi.hoisted(() => ({ store: undefined as unknown }));

vi.mock("#/server/env", () => ({
  blobStore: () => held.store,
  imageSigningSecret: () => "test-signing-secret",
}));

test("an entry's id opens the shot's row after a materialise, on the page and over the API", async () => {
  const { ctx, feature } = await mainThenFeature();
  held.store = ctx.deps.store;
  const id = await collapse(ctx, feature, "home");
  const real = await materialise(ctx.db, id);
  expect(real).not.toBe(id);

  const user = must((await ctx.db.select().from(users).where(eq(users.id, ctx.userId)))[0]);
  const page = await snapshotPageFor(ctx.db, user, {
    projectId: ctx.projectId,
    buildId: feature.id,
    snapshotId: id,
  });
  expect(page.snapshot).toMatchObject({ id: real, name: "home" });

  const token = (await issueUserToken(ctx.db, ctx.userId, "laptop", null)).token;
  const res = await call(ctx.deps, `GET /api/v1/snapshots/${id}`, token);
  expect(res.status).toBe(200);
  const body: { snapshot: { id: string; name: string } } = await res.json();
  expect(body.snapshot).toMatchObject({ id: real, name: "home" });
});
