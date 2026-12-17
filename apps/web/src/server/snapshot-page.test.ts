import * as storage from "./snapshot-metrics";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import type { PartTimer } from "./server-timing";
import { collapse, mainThenFeature } from "#/db/unchanged-shots-kit";
import { materialise } from "#/db/unchanged-shots";
import { redirect, isNotFound } from "@tanstack/react-router";
import { info } from "#/lib/log";
import { eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { members } from "#/db/schema";
import { context, onlyShot, sha, upload } from "#/diff/test-builds";
import { shot } from "#/diff/test-shots";
import { must } from "#/test/must";
import { loadSnapshotMetrics, loadSnapshotPage, snapshotPageFor } from "./snapshot-page";

/**
 * The shot page's data against a seeded store: the layout metrics uploaded with a shot reach the
 * page (its side panel's "Layout metrics"), and a shot sent without them has none.
 */

const held = vi.hoisted(() => ({
  store: undefined as unknown,
  sign: vi.fn(() => "test-signing-secret"),
}));

vi.mock("#/lib/log", () => ({ info: vi.fn(), warn: vi.fn() }));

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

test("the deferred read returns uploaded metrics or null for an unmeasured shot", async () => {
  const { ctx, user, data } = await comparison();
  const read = (input: typeof data) => loadSnapshotMetrics(ctx.db, async () => user, input);
  const metrics = must(await read(data));
  expect(Object.keys(metrics.parts)).toEqual(["button", "button.label"]);
  expect(metrics.root).toBe("button");
  const build = await upload(ctx, {
    branch: "main",
    commit: sha(2),
    shots: [{ name: "plain", png: shot() }],
  });
  const row = await onlyShot(ctx, build);
  expect(await read({ ...data, buildId: build.id, snapshotId: row.id })).toBeNull();
});

function clock(step: number) {
  let tick = 0;
  return () => tick++ * step;
}

function comparisonClock() {
  // Freeze each group at its first completion so I/O may finish in any order.
  // The final pair includes two successive flake stages, both inside ticks 26 to 30.
  const tick = clock(1);
  return () => {
    const n = tick();
    if (n >= 27 && n <= 30) return 27;
    if (n < 9 || n >= 25) return n;
    if (n >= 15 && n < 19) return Math.min(n, 17);
    return n - Math.max(0, ((n - (n >= 19 ? 19 : 9)) % 6) - 3);
  };
}

test("concurrent comparison requests log only their own elapsed time and completed stages", async () => {
  const { ctx, user, data, row } = await comparison();
  vi.mocked(info).mockClear();
  const viewer = async () => user;
  const now = comparisonClock();
  const [page, missing] = await Promise.all([
    loadSnapshotPage(ctx.db, viewer, data, now),
    loadSnapshotPage(ctx.db, viewer, { ...data, snapshotId: "private-id" }, clock(2)).catch(
      (error: unknown) => error,
    ),
  ]);
  expect(isNotFound(missing)).toBe(true);
  expect(page.snapshot.id).toBe(row.id);
  expect(page).not.toHaveProperty("metrics");
  expect(info).toHaveBeenCalledTimes(2);
  expect(info).toHaveBeenCalledWith(
    JSON.stringify({
      event: "snapshot_page_timing",
      status: "not_found",
      totalMs: 18,
      stagesMs: { auth: 2, project: 2, buildView: 2, currentShotId: 2 },
    }),
  );
  expect(vi.mocked(info).mock.calls.map(([line]): unknown => JSON.parse(line))).toContainEqual({
    event: "snapshot_page_timing",
    status: "ok",
    totalMs: 31,
    stagesMs: {
      auth: 1,
      project: 1,
      buildView: 1,
      currentShotId: 1,
      twins: 3,
      changeSet: 2,
      imageUrls: 1,
      baseline: 2,
      options: 1,
      overrides: 3,
      snapshotIgnoreBoxes: 2,
      uploadedIgnoreSource: 1,
      flags: 2,
      projectFlake: 1,
      signFlakeOrNull: 0,
    },
  });
});

test.each([
  ["auth_rejected", redirect({ to: "/" })],
  [
    "error",
    new Error("SELECT token FROM users https://example.org/?token=secret person@example.org"),
  ],
] as const)("%s propagates unchanged without leaking details", async (status, failure) => {
  const ctx = await context();
  const data = { projectId: ctx.projectId, buildId: "private", snapshotId: "private" };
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
});

async function comparison() {
  const ctx = await context();
  held.store = ctx.deps.store;
  const build = await upload(ctx, {
    branch: "main",
    commit: sha(1),
    shots: [{ name: "private shot", png: shot(), metrics: METRICS }],
  });
  const row = await onlyShot(ctx, build);
  const data = { projectId: ctx.projectId, buildId: build.id, snapshotId: row.id };
  return { ctx, user: ctx.acme.user, data, row };
}

test("a failing image stage records its duration and stops before baseline lookup", async () => {
  const { ctx, user, data } = await comparison();
  const failure = new Error("private signing failure");
  held.sign.mockImplementationOnce(() => {
    throw failure;
  });
  vi.mocked(info).mockClear();
  await expect(loadSnapshotPage(ctx.db, async () => user, data, comparisonClock())).rejects.toBe(
    failure,
  );
  expect(vi.mocked(info).mock.calls.map(([line]): unknown => JSON.parse(line))).toEqual([
    {
      event: "snapshot_page_timing",
      status: "error",
      totalMs: 15,
      stagesMs: {
        auth: 1,
        project: 1,
        buildView: 1,
        currentShotId: 1,
        twins: 3,
        changeSet: 2,
        imageUrls: 1,
      },
    },
  ]);
});

test("project, build and shot checks finish before any comparison reads", async () => {
  const { ctx, user, data } = await comparison();
  await inOrder(
    [
      [{ ...user, id: "outsider" }, data, ["project"]],
      [user, { ...data, buildId: "missing" }, ["project", "buildView"]],
      [user, { ...data, snapshotId: "missing" }, ["project", "buildView", "currentShotId"]],
    ] as const,
    async ([viewer, input, expected]) => {
      const started: string[] = [];
      const error = await snapshotPageFor(ctx.db, viewer, input, {
        async time(part, fn) {
          started.push(part);
          return fn();
        },
      }).catch((cause: unknown) => cause);
      expect(isNotFound(error)).toBe(true);
      expect(started).toEqual(expected);
      return true;
    },
  );
});

function stageBarrier() {
  const shotStarted = Promise.withResolvers<void>();
  const releaseShot = Promise.withResolvers<void>();
  const threeStarted = Promise.withResolvers<void>();
  const releaseReads = Promise.withResolvers<void>();
  const started: string[] = [];
  let active = 0;
  let peak = 0;
  const timer: PartTimer = {
    async time(part, fn) {
      started.push(part);
      active++;
      peak = Math.max(peak, active);
      try {
        if (part === "currentShotId") {
          shotStarted.resolve();
          await releaseShot.promise;
        }
        if (active === 3) threeStarted.resolve();
        if (started.length > 3) await releaseReads.promise;
        return await fn();
      } finally {
        active--;
      }
    },
  };
  return { timer, shotStarted, releaseShot, threeStarted, releaseReads, started, peak: () => peak };
}

test("three independent reads can start together only after the shot resolves", async () => {
  const { ctx, user, data } = await comparison();
  const { timer, shotStarted, releaseShot, threeStarted, releaseReads, started, peak } =
    stageBarrier();
  const page = snapshotPageFor(ctx.db, user, data, timer);
  await shotStarted.promise;
  expect(started).toEqual(["project", "buildView", "currentShotId"]);
  releaseShot.resolve();
  await threeStarted.promise;
  expect(started.slice(3)).toEqual(["twins", "changeSet", "imageUrls"]);
  releaseReads.resolve();
  await page;
  expect(peak()).toBe(3);
});

test("an old entry id opens its materialised shot in the same review order", async () => {
  const { ctx, feature } = await mainThenFeature();
  held.store = ctx.deps.store;
  const user = ctx.acme.user;
  const snapshotId = await collapse(ctx, feature, "home");
  const load = () =>
    snapshotPageFor(ctx.db, user, { projectId: ctx.projectId, buildId: feature.id, snapshotId });
  const before = await load();
  const id = await materialise(ctx.db, snapshotId);
  expect(id).not.toBe(snapshotId);
  const after = await load();
  expect(after).toMatchObject({
    names: ["about", "home"],
    position: 2,
    total: 2,
    previousId: before.previousId,
    nextId: null,
    snapshot: { id, name: "home", diffStatus: "unchanged", imageKey: before.snapshot.imageKey },
    diffOptions: before.diffOptions,
    review: before.review,
    baselineBuild: before.baselineBuild,
  });
  expect(after.previousId).toBeTruthy();
});

test.each(["projectId", "buildId", "snapshotId", "userId"])(
  "metrics reject a mismatched %s before storage",
  async (field) => {
    const { ctx, user, data } = await comparison();
    const get = vi.spyOn(storage, "snapshotMetrics");
    const input = { ...data, userId: user.id, [field]: "other" };
    const viewer = async () => ({ ...user, id: input.userId });
    expect(await loadSnapshotMetrics(ctx.db, viewer, input)).toBeNull();
    expect(get).not.toHaveBeenCalled();
  },
);
test("a blocked metrics blob cannot delay the comparison or outlive membership", async () => {
  const { ctx, user, data } = await comparison();
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const get = storage.snapshotMetrics;
  vi.spyOn(storage, "snapshotMetrics").mockImplementationOnce(async (org, key) => {
    started.resolve();
    await release.promise;
    return get(org, key);
  });
  const metrics = loadSnapshotMetrics(ctx.db, async () => user, data);
  await started.promise;
  const page = await snapshotPageFor(ctx.db, user, data);
  expect(page.images.branch).toBeTruthy();
  await ctx.db.delete(members).where(eq(members.userId, user.id));
  release.resolve();
  expect(await metrics).toBeNull();
});

test("metrics stay hidden if the session expires during the read", async () => {
  const { ctx, user, data } = await comparison();
  const viewer = vi
    .fn()
    .mockResolvedValueOnce(user)
    .mockRejectedValueOnce(redirect({ to: "/" }));
  expect(await loadSnapshotMetrics(ctx.db, viewer, data)).toBeNull();
});
