import { eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { users } from "#/db/schema";
import { type Shot, context, onlyShot, sha, upload } from "#/diff/test-builds";
import { shot } from "#/diff/test-shots";
import { must } from "#/test/must";
import { snapshotPageFor } from "./snapshot-page";

/**
 * The shot page's data against a seeded store: the layout metrics uploaded with a shot reach the
 * page (its side panel's "Layout metrics"), and a shot sent without them has none.
 */

const held = vi.hoisted(() => ({ store: undefined as unknown }));

vi.mock("#/server/env", () => ({
  blobStore: () => held.store,
  imageSigningSecret: () => "test-signing-secret",
}));

const METRICS = {
  version: "1.3",
  root: "button",
  parts: {
    button: { box: { x: 0, y: 0, w: 96, h: 40 } },
    "button.label": { box: { x: 40, y: 10, w: 40, h: 20 }, font: { size: 14, weight: 600 } },
  },
};

test("the shot page hands on the metrics uploaded with a shot, and null for a shot without them", async () => {
  const ctx = await context();
  held.store = ctx.deps.store;
  const user = must((await ctx.db.select().from(users).where(eq(users.id, ctx.userId)))[0]);
  const page = async (n: number, sent: Shot) => {
    const build = await upload(ctx, { branch: "main", commit: sha(n), shots: [sent] });
    const row = await onlyShot(ctx, build);
    return snapshotPageFor(ctx.db, user, {
      projectId: ctx.projectId,
      buildId: build.id,
      snapshotId: row.id,
    });
  };

  const measured = await page(1, { name: "measured", png: shot(), metrics: METRICS });
  const metrics = must(measured.metrics);
  expect(Object.keys(metrics.parts)).toEqual(["button", "button.label"]);
  expect(metrics.root).toBe("button");
  expect((await page(2, { name: "plain", png: shot() })).metrics).toBeNull();
});
