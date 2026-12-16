import { redirect, isNotFound } from "@tanstack/react-router";
import { info } from "#/lib/log";
import { eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { users } from "#/db/schema";
import { type Shot, context, onlyShot, sha, upload } from "#/diff/test-builds";
import { shot } from "#/diff/test-shots";
import { must } from "#/test/must";
import { loadSnapshotPage, snapshotPageFor } from "./snapshot-page";

/**
 * The shot page's data against a seeded store: the layout metrics uploaded with a shot reach the
 * page (its side panel's "Layout metrics"), and a shot sent without them has none.
 */

const held = vi.hoisted(() => ({
  store: undefined as unknown,
  sign: vi.fn(() => "test-signing-secret"),
}));

vi.mock("#/server/env", () => ({
  blobStore: () => held.store,
  imageSigningSecret: held.sign,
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

vi.mock("#/lib/log", () => ({ info: vi.fn(), warn: vi.fn() }));

function clock(step: number) {
  let tick = 0;
  return () => tick++ * step;
}

test("concurrent comparison requests log only their own elapsed time and completed stages", async () => {
  const { ctx, user, data, row } = await comparison();
  vi.mocked(info).mockClear();
  const viewer = async () => user;
  const [page, missing] = await Promise.all([
    loadSnapshotPage(ctx.db, viewer, data, clock(1)),
    loadSnapshotPage(ctx.db, viewer, { ...data, snapshotId: "private-id" }, clock(2)).catch(
      (error: unknown) => error,
    ),
  ]);
  expect(isNotFound(missing)).toBe(true);
  expect(page.snapshot.id).toBe(row.id);
  expect(page.metrics?.root).toBe("button");
  expect(info).toHaveBeenCalledTimes(2);
  expect(info).toHaveBeenCalledWith(
    JSON.stringify({
      event: "snapshot_page_timing",
      status: "not_found",
      totalMs: 18,
      stagesMs: { auth: 2, project: 2, buildView: 2, currentShotId: 2 },
    }),
  );
  expect(info).toHaveBeenCalledWith(
    JSON.stringify({
      event: "snapshot_page_timing",
      status: "ok",
      totalMs: 33,
      stagesMs: {
        auth: 1,
        project: 1,
        buildView: 1,
        currentShotId: 1,
        twins: 1,
        changeSet: 1,
        imageUrls: 1,
        baseline: 1,
        metrics: 1,
        options: 1,
        overrides: 1,
        snapshotIgnoreBoxes: 1,
        uploadedIgnoreSource: 1,
        flags: 1,
        projectFlake: 1,
        signFlakeOrNull: 1,
      },
    }),
  );
});

test("auth redirects and unexpected failures propagate unchanged without leaking details", async () => {
  const ctx = await context();
  const data = { projectId: ctx.projectId, buildId: "private", snapshotId: "private" };
  for (const [status, failure] of [
    ["auth_rejected", redirect({ to: "/" })],
    [
      "error",
      new Error("SELECT token FROM users https://example.org/?token=secret person@example.org"),
    ],
  ] as const) {
    vi.mocked(info).mockClear();
    await expect(
      loadSnapshotPage(
        ctx.db,
        async () => {
          throw failure;
        },
        data,
        clock(0),
      ),
    ).rejects.toBe(failure);
    expect(vi.mocked(info).mock.calls).toEqual([
      [
        JSON.stringify({
          event: "snapshot_page_timing",
          status,
          totalMs: 0,
          stagesMs: { auth: 0 },
        }),
      ],
    ]);
  }
});

async function comparison() {
  const ctx = await context();
  held.store = ctx.deps.store;
  const user = must((await ctx.db.select().from(users).where(eq(users.id, ctx.userId)))[0]);
  const build = await upload(ctx, {
    branch: "main",
    commit: sha(1),
    shots: [{ name: "private shot", png: shot(), metrics: METRICS }],
  });
  const row = await onlyShot(ctx, build);
  const data = { projectId: ctx.projectId, buildId: build.id, snapshotId: row.id };
  return { ctx, user, data, row };
}

test("a failing image stage records its duration and stops before baseline lookup", async () => {
  const { ctx, user, data } = await comparison();
  const failure = new Error("private signing failure");
  held.sign.mockImplementationOnce(() => {
    throw failure;
  });
  vi.mocked(info).mockClear();
  await expect(loadSnapshotPage(ctx.db, async () => user, data, clock(1))).rejects.toBe(failure);
  expect(vi.mocked(info).mock.calls).toEqual([
    [
      JSON.stringify({
        event: "snapshot_page_timing",
        status: "error",
        totalMs: 15,
        stagesMs: {
          auth: 1,
          project: 1,
          buildView: 1,
          currentShotId: 1,
          twins: 1,
          changeSet: 1,
          imageUrls: 1,
        },
      }),
    ],
  ]);
});
