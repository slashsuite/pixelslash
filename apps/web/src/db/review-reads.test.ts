import { seededStore, testDb } from "#/test/store";
import { getProject } from "./project-read";
import { world } from "./twins-test-support";
import { twinsForShot, twinsOfBuild } from "./twins";
import { twinEntryOf } from "#/lib/twins";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { expect, test } from "vitest";
import { context, sha, upload } from "#/diff/test-builds";
import { shot } from "#/diff/test-shots";
import { createBuild } from "./builds";
import { buildView } from "./review";
import { NotFoundError } from "./db";

test("a missing or foreign build stops at the project-scoped build lookup", async () => {
  const statements: string[] = [];
  const ctx = await context((query) => statements.push(query));
  const build = await upload(ctx, {
    branch: "main",
    commit: sha(1),
    shots: [{ name: "home", png: shot() }],
  });
  await inOrder(
    [
      [ctx.projectId, "missing"],
      ["other", build.id],
    ] as const,
    async ([projectId, buildId]) => {
      statements.length = 0;
      await expect(
        buildView(ctx.db, projectId, buildId, { defaultBranch: "main" }),
      ).rejects.toThrow(NotFoundError);
      expect(statements).toHaveLength(1);
      return true;
    },
  );
});

test("comparison order, metadata and twins match the whole build including missing platforms", async () => {
  const { db, web, build, userId } = await world();
  const project = await getProject(db, userId, web);
  await build(web, 1, [{ platform: "ios", name: "other", state: "accepted" }]);
  const id = await build(web, 2, [
    { platform: "linux", metrics: true, by: true },
    { platform: "android" },
    { platform: "linux", name: "removed", diff: "removed" },
    { platform: "linux", name: "other" },
  ]);
  const full = await buildView(db, web, id);
  const view = await buildView(db, web, id, { defaultBranch: "main" });
  expect(view).toEqual(full);
  const twins = await twinsOfBuild(db, id);
  await inOrder(view.snapshots, async (row) => {
    expect(await twinsForShot(db, project, view, row)).toEqual(twinEntryOf(twins, row.id));
    return true;
  });
});

function buildBarrier() {
  const lookup = Promise.withResolvers<void>();
  const allowBuild = Promise.withResolvers<void>();
  const three = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let measuring = false;
  let calls = 0;
  let active = 0;
  let peak = 0;
  const db = testDb(undefined, async () => {
    if (!measuring) return;
    calls++;
    active++;
    peak = Math.max(peak, active);
    if (calls === 1) {
      lookup.resolve();
      await allowBuild.promise;
    } else {
      if (active === 3) three.resolve();
      await release.promise;
    }
    active--;
  });
  return {
    db,
    lookup,
    allowBuild,
    three,
    release,
    start: () => {
      measuring = true;
    },
    calls: () => calls,
    peak: () => peak,
  };
}

test("comparison waits for the build before starting three independent reads", async () => {
  const { db, lookup, allowBuild, three, release, start, calls, peak } = buildBarrier();
  const { project } = await seededStore({ db });
  const id = await createBuild(db, project.id, {
    commitSha: sha(1),
    branch: "feature",
    mergeBaseSha: null,
    ancestorShas: [],
    prNumber: null,
  });
  start();
  const page = buildView(db, project.id, id, { defaultBranch: "main" });
  await lookup.promise;
  expect(calls()).toBe(1);
  allowBuild.resolve();
  await three.promise;
  expect(calls()).toBe(4);
  release.resolve();
  expect((await page).snapshots).toEqual([]);
  expect(peak()).toBe(3);
});
