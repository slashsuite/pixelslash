import * as storage from "./snapshot-metrics";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import {
  METRICS,
  approvalQueriesWithoutComparison,
  clock,
  scannedApprovalChain,
  mainCounts,
  twoHopCounts,
  buildStages,
  throughShot,
  comparisonClock,
  stageBarrier,
} from "./snapshot-timing-kit";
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

test("concurrent comparison requests log only their own elapsed time and completed stages", async () => {
  const { ctx, user, data, row } = await comparison();
  vi.mocked(info).mockClear();
  const viewer = async () => user;
  const now = comparisonClock();
  const missingClock = comparisonClock();
  const [page, missing] = await Promise.all([
    loadSnapshotPage(ctx.db, viewer, data, now),
    loadSnapshotPage(
      ctx.db,
      viewer,
      { ...data, snapshotId: "private-id" },
      () => missingClock() * 2,
    ).catch((error: unknown) => error),
  ]);
  expect(isNotFound(missing)).toBe(true);
  expect(page.snapshot.id).toBe(row.id);
  expect(page).not.toHaveProperty("metrics");
  expect(info).toHaveBeenCalledTimes(2);
  expect(vi.mocked(info).mock.calls.map(([line]): unknown => JSON.parse(line))).toContainEqual({
    event: "snapshot_page_timing",
    status: "not_found",
    totalMs: 42,
    counts: mainCounts,
    stagesMs: {
      auth: 2,
      project: 2,
      ...Object.fromEntries(Object.entries(buildStages).map(([key, value]) => [key, value * 2])),
      currentShotId: 2,
    },
  });
  expect(vi.mocked(info).mock.calls.map(([line]): unknown => JSON.parse(line))).toContainEqual({
    event: "snapshot_page_timing",
    status: "ok",
    totalMs: 43,
    counts: mainCounts,
    stagesMs: {
      auth: 1,
      project: 1,
      ...buildStages,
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

test("comparison counts scanned shots and two hops back to an earlier approval", async () => {
  const { ctx, first, current, row } = await scannedApprovalChain();
  held.store = ctx.deps.store;
  vi.mocked(info).mockClear();
  const page = await loadSnapshotPage(
    ctx.db,
    async () => ctx.acme.user,
    { projectId: ctx.projectId, buildId: current.id, snapshotId: row.id },
    clock(1),
  );
  expect(page.snapshot.approvedEarlier?.buildId).toBe(first.id);
  const event: unknown = JSON.parse(must(vi.mocked(info).mock.calls[0])[0]);
  expect(event).toHaveProperty("counts", twoHopCounts);
  expect(event).toMatchObject({
    stagesMs: {
      "buildView.approvalFirstHop": 3,
      "buildView.approvalHop0": 1,
      "buildView.approvalHop1": 1,
      "buildView.approvalPixels": 1,
    },
  });
  // Without the comparison's known default branch, one more SELECT resolves it.
  const { queries, calls, stages } = await approvalQueriesWithoutComparison(ctx, current.id);
  expect(queries).toBe(7);
  expect(calls).toBe(5);
  expect(stages).toContain("buildView.approvalDefaultBranch");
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
        counts: {},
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
      totalMs: 27,
      counts: mainCounts,
      stagesMs: {
        auth: 1,
        project: 1,
        ...buildStages,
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
      [user, { ...data, buildId: "missing" }, ["project", "buildView", "buildView.build"]],
      [user, { ...data, snapshotId: "missing" }, throughShot],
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

test("three independent reads can start together only after the shot resolves", async () => {
  const { ctx, user, data } = await comparison();
  const { timer, shotStarted, releaseShot, threeStarted, releaseReads, started, peak } =
    stageBarrier();
  const page = snapshotPageFor(ctx.db, user, data, timer);
  await shotStarted.promise;
  expect(started).toEqual(throughShot);
  releaseShot.resolve();
  await threeStarted.promise;
  expect(started.slice(throughShot.length)).toEqual(["twins", "changeSet", "imageUrls"]);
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
