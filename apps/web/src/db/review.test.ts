import { seededStore, testDb } from "#/test/store";
import { world } from "./twins-test-support";
import { twinsForShot, twinsOfBuild } from "./twins";
import { twinEntryOf } from "#/lib/twins";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { describe, expect, test } from "vitest";
import { context, sha, upload } from "#/diff/test-builds";
import { RED, shot } from "#/diff/test-shots";
import { groupOf } from "#/lib/snapshot-groups";
import { createBuild } from "./builds";
import { createOrg } from "./orgs";
import { signInGithubUser } from "./users";
import { NotFoundError } from "./db";
import { snapshots as snapshotRows } from "./schema";
import { listBuilds } from "./build-list";
import { acceptAllSnapshots, buildView, decideAll, decideShot, reviewSnapshot } from "./review";
import { NotReviewableError } from "./reviewable";
import { isFirstBuild } from "./first-build";
import { must } from "#/test/must";

const block = { x: 8, y: 8, w: 12, h: 12, rgb: RED };

/** A main build plus a feature build that changes one shot, adds one and drops one. */
async function twoBuilds() {
  const ctx = await context();
  await upload(ctx, {
    branch: "main",
    commit: sha(1),
    shots: [
      { name: "home", png: shot() },
      { name: "about", png: shot() },
      { name: "contact", png: shot() },
    ],
  });
  const feature = await upload(ctx, {
    branch: "feature",
    commit: sha(2),
    mergeBase: sha(1),
    shots: [
      { name: "home", png: shot() },
      { name: "about", png: shot({ blocks: [block] }) },
      { name: "pricing", png: shot() },
    ],
  });
  return { ctx, feature };
}

describe("the review model reads", () => {
  test("a build is grouped changed / new / removed / unchanged, and the walk order follows", async () => {
    const { ctx, feature } = await twoBuilds();
    expect(feature.status).toBe("changes");
    const view = await buildView(ctx.db, ctx.projectId, feature.id);
    expect(view.snapshots.map((s) => `${s.name}:${s.diffStatus}:${s.reviewState}`)).toEqual([
      "about:changed:pending",
      "pricing:new:pending",
      "contact:removed:pending",
      "home:unchanged:pending",
    ]);
    const about = view.snapshots[0];
    expect(about?.diffResult?.regions.length).toBeGreaterThan(0);
    expect(about?.diffResult?.regions[0]?.kind).toBe("change");
  });

  test("the project page lists builds newest first with counts", async () => {
    const { ctx } = await twoBuilds();
    const builds = await listBuilds(ctx.db, ctx.projectId);
    expect(builds.map((b) => b.branch)).toEqual(["feature", "main"]);
    expect(builds[0]?.counts).toMatchObject({
      changed: 1,
      new: 1,
      removed: 1,
      unchanged: 1,
      pending: 4,
    });
    expect(builds[1]?.counts).toMatchObject({ new: 3, changed: 0, pending: 0 });
  });

  test("a shot of an errored build is not measured, never a re-baseline", async () => {
    const ctx = await context();
    await upload(ctx, { branch: "main", commit: sha(1), shots: [{ name: "home", png: shot() }] });
    const errored = await upload(
      ctx,
      {
        branch: "feat/x",
        commit: sha(2),
        mergeBase: sha(1),
        shots: [{ name: "home", png: shot({ blocks: [block] }) }],
      },
      {
        now: () => {
          throw new Error("isolate died");
        },
      },
    );
    expect(errored.status).toBe("errored");
    const summary = (await listBuilds(ctx.db, ctx.projectId)).find((b) => b.branch === "feat/x");
    expect(summary?.counts).toMatchObject({ unmeasured: 1, rebaseline: 0, changed: 0 });
    const view = await buildView(ctx.db, ctx.projectId, errored.id);
    expect(view.snapshots.map((s) => groupOf(s))).toEqual(["unmeasured"]);
  });

  test("a build after an errored first build is the first baseline (ob 1718)", async () => {
    const ctx = await context();
    const errored = await upload(
      ctx,
      { branch: "main", commit: sha(1), shots: [{ name: "home", png: shot() }] },
      {
        now: () => {
          throw new Error("isolate died");
        },
      },
    );
    expect(errored.status).toBe("errored");
    const next = await upload(ctx, {
      branch: "main",
      commit: sha(2),
      shots: [{ name: "home", png: shot() }],
    });
    expect(await isFirstBuild(ctx.db, next)).toBe(true);
    const view = await buildView(ctx.db, ctx.projectId, next.id);
    expect(view.snapshots.map((s) => s.diffStatus)).toEqual(["new"]);
  });

  test("a build after an accepted earlier build is not the first baseline (ob 1718)", async () => {
    const ctx = await context();
    await upload(ctx, { branch: "main", commit: sha(1), shots: [{ name: "home", png: shot() }] });
    const next = await upload(ctx, {
      branch: "main",
      commit: sha(2),
      shots: [{ name: "home", png: shot() }],
    });
    expect(await isFirstBuild(ctx.db, next)).toBe(false);
  });

  test("accepting the changed and the new shot records the reviewer and passes the build", async () => {
    const { ctx, feature } = await twoBuilds();
    const view = await buildView(ctx.db, ctx.projectId, feature.id);
    const about = must(
      view.snapshots.find((s) => s.name === "about"),
      "the about shot",
    );
    const status = await reviewSnapshot(ctx.db, {
      projectId: ctx.projectId,
      snapshotId: about.id,
      state: "accepted",
      userId: ctx.userId,
    });
    // The new shot still waits (PS-284).
    expect(status).toBe("changes");
    const pricing = must(
      view.snapshots.find((s) => s.name === "pricing"),
      "the pricing shot",
    );
    expect(
      await reviewSnapshot(ctx.db, {
        projectId: ctx.projectId,
        snapshotId: pricing.id,
        state: "accepted",
        userId: ctx.userId,
      }),
    ).toBe("passed");
    const after = await buildView(ctx.db, ctx.projectId, feature.id);
    const reviewed = after.snapshots.find((s) => s.id === about.id);
    expect(reviewed?.reviewState).toBe("accepted");
    expect(reviewed?.reviewedBy).toBe("ada");
    expect(reviewed?.reviewedAt).toBeInstanceOf(Date);
  });

  test("a rejection fails the build, and accept-all cannot undo it", async () => {
    const { ctx, feature } = await twoBuilds();
    const view = await buildView(ctx.db, ctx.projectId, feature.id);
    const about = must(
      view.snapshots.find((s) => s.name === "about"),
      "the about shot",
    );
    const status = await reviewSnapshot(ctx.db, {
      projectId: ctx.projectId,
      snapshotId: about.id,
      state: "rejected",
      userId: ctx.userId,
    });
    expect(status).toBe("failed");
    await expect(
      acceptAllSnapshots(ctx.db, {
        projectId: ctx.projectId,
        buildId: feature.id,
        userId: ctx.userId,
      }),
    ).rejects.toThrow(NotReviewableError);
    const after = await buildView(ctx.db, ctx.projectId, feature.id);
    expect(after.build.status).toBe("failed");
  });

  test("accept all records every shot and passes the build", async () => {
    const { ctx, feature } = await twoBuilds();
    const status = await acceptAllSnapshots(ctx.db, {
      projectId: ctx.projectId,
      buildId: feature.id,
      userId: ctx.userId,
    });
    expect(status).toBe("passed");
    const after = await buildView(ctx.db, ctx.projectId, feature.id);
    expect(after.build.status).toBe("passed");
    for (const snapshot of after.snapshots) {
      expect(snapshot.reviewState).toBe("accepted");
      expect(snapshot.reviewedBy).toBe("ada");
    }
  });

  test("another project's build and snapshot are 404, and an open build is not reviewable", async () => {
    const { ctx, feature } = await twoBuilds();
    await expect(buildView(ctx.db, ctx.other.project.id, feature.id)).rejects.toThrow(
      NotFoundError,
    );
    expect(await listBuilds(ctx.db, ctx.other.project.id)).toEqual([]);

    const view = await buildView(ctx.db, ctx.projectId, feature.id);
    const about = must(
      view.snapshots.find((s) => s.name === "about"),
      "the about shot",
    );
    await expect(
      reviewSnapshot(ctx.db, {
        projectId: ctx.other.project.id,
        snapshotId: about.id,
        state: "accepted",
        userId: ctx.userId,
      }),
    ).rejects.toThrow(NotFoundError);

    const open = await createBuild(ctx.db, ctx.projectId, {
      commitSha: sha(9),
      branch: "feature",
      mergeBaseSha: null,
      ancestorShas: [],
      prNumber: null,
    });
    await expect(
      acceptAllSnapshots(ctx.db, {
        projectId: ctx.projectId,
        buildId: open,
        userId: ctx.userId,
      }),
    ).rejects.toThrow(NotReviewableError);
  });
});

type Ctx = Awaited<ReturnType<typeof twoBuilds>>["ctx"];

/** A signed-in user of another org: the case a project id from a shared link reaches. */
async function outsider(ctx: Ctx) {
  const user = await signInGithubUser(ctx.db, {
    githubId: 2,
    login: "eve",
    name: null,
    avatarUrl: null,
  });
  await createOrg(ctx.db, user.id, "Elsewhere");
  return user;
}

const reviewStates = async (ctx: Ctx) =>
  (await ctx.db.select().from(snapshotRows)).map((s) => [s.id, s.reviewState, s.reviewedBy]);

describe("a decision needs a member of the project's org", () => {
  test("a non-member's shot decision is not-found and changes nothing", async () => {
    const { ctx, feature } = await twoBuilds();
    const eve = await outsider(ctx);
    const view = await buildView(ctx.db, ctx.projectId, feature.id);
    const about = must(
      view.snapshots.find((s) => s.name === "about"),
      "the about shot",
    );
    const before = await reviewStates(ctx);
    await inOrder(["accepted", "rejected"] as const, async (state) => {
      await expect(
        decideShot(ctx.db, {
          projectId: ctx.projectId,
          snapshotId: about.id,
          state,
          userId: eve.id,
        }),
      ).rejects.toThrow(NotFoundError);
      return true;
    });
    expect(await reviewStates(ctx)).toEqual(before);
    const after = await buildView(ctx.db, ctx.projectId, feature.id);
    expect(after.build.status).toBe("changes");
  });

  test("a non-member's accept-all is not-found and changes nothing", async () => {
    const { ctx, feature } = await twoBuilds();
    const eve = await outsider(ctx);
    const before = await reviewStates(ctx);
    await expect(
      decideAll(ctx.db, { projectId: ctx.projectId, buildId: feature.id, userId: eve.id }),
    ).rejects.toThrow(NotFoundError);
    expect(await reviewStates(ctx)).toEqual(before);
    const after = await buildView(ctx.db, ctx.projectId, feature.id);
    expect(after.build.status).toBe("changes");
  });

  test("the refusal is the one a missing project gets, so it leaks nothing", async () => {
    const { ctx, feature } = await twoBuilds();
    const eve = await outsider(ctx);
    const missing = new NotFoundError("project");
    await expect(
      decideAll(ctx.db, { projectId: ctx.projectId, buildId: feature.id, userId: eve.id }),
    ).rejects.toThrow(missing.message);
    await expect(
      decideAll(ctx.db, { projectId: "no-such-project", buildId: feature.id, userId: ctx.userId }),
    ).rejects.toThrow(missing.message);
  });
});

test("a missing or foreign build stops at the project-scoped build lookup", async () => {
  const statements: string[] = [];
  const ctx = await context((query) => statements.push(query));
  const build = await upload(ctx, {
    branch: "main",
    commit: sha(1),
    shots: [{ name: "home", png: shot() }],
  });
  for (const [projectId, buildId] of [
    [ctx.projectId, "missing"],
    ["other", build.id],
  ] as const) {
    statements.length = 0;
    await expect(buildView(ctx.db, projectId, buildId)).rejects.toThrow(NotFoundError);
    expect(statements).toHaveLength(1);
  }
});

test("comparison order, metadata and twins match the whole build including missing platforms", async () => {
  const { db, web, build } = await world();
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
    expect(await twinsForShot(db, view, row)).toEqual(twinEntryOf(twins, row.id));
    return true;
  });
});

test("comparison waits for the build before starting three independent reads", async () => {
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
  const { project } = await seededStore({ db });
  const id = await createBuild(db, project.id, {
    commitSha: sha(1),
    branch: "feature",
    mergeBaseSha: null,
    ancestorShas: [],
    prNumber: null,
  });
  measuring = true;
  const page = buildView(db, project.id, id, { defaultBranch: "main" });
  await lookup.promise;
  expect(calls).toBe(1);
  allowBuild.resolve();
  await three.promise;
  expect(calls).toBe(4);
  release.resolve();
  expect((await page).snapshots).toEqual([]);
  expect(peak).toBe(3);
});
