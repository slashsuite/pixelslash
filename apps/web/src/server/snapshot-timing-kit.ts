import { acceptAllSnapshots } from "#/db/review";
import { snapshots } from "#/db/schema";
import { context, rows, sha, upload } from "#/diff/test-builds";
import { shot } from "#/diff/test-shots";
import { must } from "#/test/must";
import { eq } from "drizzle-orm";
import type { PartTimer } from "./server-timing";
export function clock(step: number) {
  let tick = 0;
  return () => tick++ * step;
}

export const mainCounts = {
  shots: 1,
  a11yScanned: 0,
  a11yQueries: 0,
  approvalQueries: 0,
  approvalHops: 0,
};
export const buildStages = {
  "buildView.build": 1,
  "buildView.shots": 3,
  "buildView.approvedEarlier": 2,
  "buildView.carriedRoots": 1,
  "buildView.a11y": 1,
  "buildView.map": 1,
  buildView: 13,
};
export const throughShot = [
  "project",
  "buildView",
  "buildView.build",
  "buildView.shots",
  "buildView.approvedEarlier",
  "buildView.carriedRoots",
  "buildView.a11y",
  "buildView.map",
  "currentShotId",
];

export function comparisonClock() {
  // Freeze each group at its first completion so I/O may finish in any order.
  // The final pair includes two successive flake stages, both inside ticks 38 to 42.
  const tick = clock(1);
  return () => {
    const n = tick();
    if (n >= 39 && n <= 42) return 39;
    for (const end of [11, 24, 29, 34]) if (n >= end && n <= end + (end === 29 ? 1 : 2)) return end;
    return n;
  };
}

export function stageBarrier() {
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
      if (part.startsWith("buildView.")) return fn();
      active++;
      peak = Math.max(peak, active);
      try {
        if (part === "currentShotId") {
          shotStarted.resolve();
          await releaseShot.promise;
        }
        if (active === 3) threeStarted.resolve();
        if (started.length > throughShot.length) await releaseReads.promise;
        return await fn();
      } finally {
        active--;
      }
    },
  };
  return { timer, shotStarted, releaseShot, threeStarted, releaseReads, started, peak: () => peak };
}

export async function scannedApprovalChain() {
  const ctx = await context();

  const feature = (n: number) =>
    upload(ctx, {
      branch: "feature",
      commit: sha(n),
      shots: ["one", "two"].map((name) => ({ name, png: shot() })),
    });
  const first = await feature(1);
  await acceptAllSnapshots(ctx.db, {
    projectId: ctx.projectId,
    buildId: first.id,
    userId: ctx.userId,
  });
  await feature(2);
  const current = await feature(3);
  await ctx.db
    .update(snapshots)
    .set({ a11y: { violations: [] } })
    .where(eq(snapshots.buildId, current.id));
  const row = must((await rows(ctx, current))[0]);
  return { ctx, first, current, row };
}
