import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { baselineBuildOf } from "#/db/baseline-build";
import { type Build, getBuild } from "#/db/builds";
import { setGithubRepo } from "#/db/orgs";
import { countBuilds } from "#/db/build-counts";
import { buildView, reviewSnapshot } from "#/db/review";
import { counts as apiCounts } from "#/api/read";
import { tabCounts } from "#/lib/build-tabs";
import { awaitsDecision, reviewGroupOf } from "#/lib/snapshot-groups";
import { builds, snapshots } from "#/db/schema";
import { fakeGithub } from "#/github/test-github";
import { type StatusBody, syncCheckRuns } from "#/github/check-run";
import { rediffShots } from "./rerun";
import { type BuildSpec, type Ctx, type Shot, context, rows, sha, upload } from "./test-builds";
import { RED, shot } from "./test-shots";

/**
 * A branch build never ends `passed` while a shot that differs from main is still undecided
 * (PS-284). On the LAN an open change was dropped by a build that measured nothing (before
 * PS-282), the build after it ended `passed` carrying nothing, and the next one took that as its
 * baseline: 1,223 shots unchanged against it, yet five changed and 26 new against main.
 */

const white = shot();
const red = shot({ blocks: [{ x: 8, y: 8, w: 16, h: 12, rgb: RED }] });

/** `home` is on main as it is; `about` differs from main; `pricing` is not on main. */
const featShots = (): Shot[] => [
  { name: "home", png: white },
  { name: "about", png: red },
  { name: "pricing", png: red },
];

const onFeat = (commit: number, list: Shot[] = featShots()): BuildSpec => ({
  branch: "feat",
  commit: sha(commit),
  mergeBase: sha(1),
  shots: list,
});

async function onMain() {
  const ctx = await context();
  await upload(ctx, {
    branch: "main",
    commit: sha(1),
    shots: [
      { name: "home", png: white },
      { name: "about", png: white },
    ],
  });
  return ctx;
}

const byName = async (ctx: Ctx, build: Build) =>
  Object.fromEntries((await rows(ctx, build)).map((row) => [row.name, row]));

/**
 * The state the LAN builds were left in before PS-282: shots that were never measured against
 * anything (build 6940ccb7), or that read "no change" against one of those and carried nothing
 * (4f012650).
 */
async function leftPassed(ctx: Ctx, build: Build, unmeasured: boolean) {
  await ctx.db
    .update(snapshots)
    .set({
      carriedFrom: null,
      reviewState: "pending",
      ...(unmeasured
        ? { diffStatus: null, diffResult: null, rebaselineNeeded: true, baselineSnapshotId: null }
        : { diffStatus: "unchanged" as const }),
      mainDiffStatus: null,
      mainDiffResult: null,
      mainBaselineKey: null,
      mainDiffKey: null,
    })
    .where(eq(snapshots.buildId, build.id));
  await ctx.db.update(builds).set({ status: "passed" }).where(eq(builds.id, build.id));
}

/** The chain from the ticket: an open change, a build that measured nothing, one that passed on it, a new one. */
async function theChain() {
  const ctx = await onMain();
  const first = await upload(ctx, onFeat(2));
  expect(first.status).toBe("changes");
  const measuredNothing = await upload(ctx, onFeat(3));
  await leftPassed(ctx, measuredNothing, true);
  const passedOnIt = await upload(ctx, onFeat(4));
  await leftPassed(ctx, passedOnIt, false);
  // `leftPassed` wrote a baseline-less state; the third build compared with the second's shots.
  const secondShots = await rows(ctx, measuredNothing);
  await inOrder(await rows(ctx, passedOnIt), async (row) => {
    const base = secondShots.find((s) => s.name === row.name);
    await ctx.db
      .update(snapshots)
      .set({ baselineSnapshotId: base?.id ?? null })
      .where(eq(snapshots.id, row.id));
    return true;
  });
  return { ctx, first, measuredNothing, passedOnIt };
}

async function decide(ctx: Ctx, snapshotId: string, state: "accepted" | "rejected") {
  return reviewSnapshot(ctx.db, {
    projectId: ctx.projectId,
    snapshotId,
    state,
    userId: ctx.userId,
  });
}

/** The commit status the build gets on GitHub, as it is sent. */
async function statusOf(ctx: Ctx, buildId: string): Promise<StatusBody> {
  await setGithubRepo(ctx.db, ctx.userId, ctx.projectId, "acme/web");
  const github = fakeGithub();
  await syncCheckRuns(
    { db: ctx.db, app: github.app({ timeoutMs: 50 }), token: null, publicUrl: "https://ps.test/" },
    [buildId],
  );
  const body = github.statusCalls().at(-1);
  if (!body) throw new Error("no commit status was sent");
  return statusBody(body.raw);
}

/** A commit status as it was sent to GitHub; a body that is not one fails the test. */
function statusBody(raw: string): StatusBody {
  const sent: unknown = JSON.parse(raw);
  if (!isStatusBody(sent)) throw new Error(`not a commit status: ${raw}`);
  return sent;
}

const STATES: ReadonlySet<unknown> = new Set(["pending", "success", "failure"]);
const field = (x: object, key: string): unknown => Reflect.get(x, key);
const isStatusBody = (x: unknown): x is StatusBody =>
  typeof x === "object" &&
  x !== null &&
  STATES.has(field(x, "state")) &&
  typeof field(x, "context") === "string" &&
  typeof field(x, "description") === "string" &&
  ["string", "undefined"].includes(typeof field(x, "target_url"));

describe("open changes against main (PS-284)", () => {
  test("a build after the chain ends at changes, and its status waits on the changed and new shots", async () => {
    const { ctx, passedOnIt } = await theChain();
    expect((await getBuild(ctx.db, ctx.projectId, passedOnIt.id)).status).toBe("passed");

    const next = await upload(ctx, onFeat(5));
    const shots = await byName(ctx, next);
    // Against its previous build every shot is unchanged, which is the whole of rule 1.
    expect(Object.values(shots).map((s) => s.diffStatus)).toEqual([
      "unchanged",
      "unchanged",
      "unchanged",
    ]);
    expect(shots["about"]).toMatchObject({ mainDiffStatus: "changed", reviewState: "pending" });
    expect(shots["pricing"]).toMatchObject({ mainDiffStatus: "new", reviewState: "pending" });
    expect(shots["about"]?.carriedFrom).not.toBeNull();
    expect(shots["pricing"]?.carriedFrom).not.toBeNull();
    expect(shots["home"]?.carriedFrom).toBeNull();
    expect(next.status).toBe("changes");

    const status = await statusOf(ctx, next.id);
    expect(status).toMatchObject({ state: "pending", description: "2 changes to review" });
  });

  test("the build page files the carried shots under Changed and New, and the API keeps them unchanged (PS-285)", async () => {
    const { ctx } = await theChain();
    const next = await upload(ctx, onFeat(5));
    const counts = (await countBuilds(ctx.db, [next.id])).get(next.id);
    expect(counts).toMatchObject({ changed: 1, new: 1, unchanged: 1, toReview: 2 });

    const view = await buildView(ctx.db, ctx.projectId, next.id);
    const order = view.snapshots.map((s) => [s.name, reviewGroupOf(s)]);
    expect(order).toEqual([
      ["about", "changed"],
      ["pricing", "new"],
      ["home", "unchanged"],
    ]);
    expect(tabCounts(view.snapshots)).toMatchObject({ changed: 1, new: 1, unchanged: 1 });
    // The API's counts and each shot's `group` are the measured ones, as before.
    expect(counts).toBeDefined();
    expect(apiCounts(counts!)).toMatchObject({
      changed: 0,
      new: 0,
      unchanged: 3,
      against_main: { changed: 1, new: 1 },
    });
  });

  test("accepting the open shots turns the build and its status to passed", async () => {
    const { ctx } = await theChain();
    const next = await upload(ctx, onFeat(5));
    expect(next.status).toBe("changes");
    const shots = await byName(ctx, next);
    await decide(ctx, shots["about"]!.id, "accepted");
    expect(await decide(ctx, shots["pricing"]!.id, "accepted")).toBe("passed");

    expect((await getBuild(ctx.db, ctx.projectId, next.id)).status).toBe("passed");
    expect(await statusOf(ctx, next.id)).toMatchObject({
      state: "success",
      description: "All changes accepted",
    });

    // The decision holds for the build after it: the shots are accepted, not open again.
    const after = await upload(ctx, onFeat(6));
    expect(after.status).toBe("passed");
  });

  test("a branch build unchanged against main and its previous build still passes", async () => {
    const ctx = await onMain();
    const same: Shot[] = [
      { name: "home", png: white },
      { name: "about", png: white },
    ];
    const first = await upload(ctx, onFeat(2, same));
    const second = await upload(ctx, onFeat(3, same));
    expect(first.status).toBe("passed");
    expect(second.status).toBe("passed");
    const shots = await rows(ctx, second);
    expect(shots.map((s) => [s.mainDiffStatus, s.carriedFrom])).toEqual([
      ["unchanged", null],
      ["unchanged", null],
    ]);
  });

  test("a change accepted on the branch, then unchanged, stays decided and passes", async () => {
    const ctx = await onMain();
    const withChange: Shot[] = [
      { name: "home", png: white },
      { name: "about", png: red },
    ];
    const first = await upload(ctx, onFeat(2, withChange));
    expect(first.status).toBe("changes");
    const shots = await byName(ctx, first);
    expect(await decide(ctx, shots["about"]!.id, "accepted")).toBe("passed");
    const second = await upload(ctx, onFeat(3, withChange));
    expect(second.status).toBe("passed");
    expect((await byName(ctx, second))["about"]).toMatchObject({
      diffStatus: "unchanged",
      carriedFrom: null,
    });
  });

  test("re-running a shot of a build that passed on open changes corrects its verdict, no upload", async () => {
    const { ctx } = await theChain();
    // cd6e40b5 as the LAN holds it: unchanged against its baseline, differing from main, `passed`.
    const next = await upload(ctx, onFeat(5));
    expect(next.status).toBe("changes");
    await ctx.db.update(snapshots).set({ carriedFrom: null }).where(eq(snapshots.buildId, next.id));
    await ctx.db.update(builds).set({ status: "passed" }).where(eq(builds.id, next.id));
    const before = await byName(ctx, next);
    expect(before["about"]?.mainDiffStatus).toBe("changed");

    const done = await rediffShots(
      { db: ctx.db, blobs: ctx.scoped },
      await getBuild(ctx.db, ctx.projectId, next.id),
      [before["home"]!.id],
    );
    expect(done.status).toBe("changes");
    const after = await byName(ctx, next);
    expect(after["about"]?.carriedFrom).not.toBeNull();
    expect(after["pricing"]?.carriedFrom).not.toBeNull();
    expect(after["home"]?.carriedFrom).toBeNull();
    // Nothing else was rewritten: the stored results are the ones the build had.
    expect(after["about"]?.mainDiffStatus).toBe("changed");
    expect(after["about"]?.diffStatus).toBe("unchanged");
  });
});

async function viewOf(ctx: Ctx, build: Build) {
  const view = await buildView(ctx.db, ctx.projectId, build.id);
  return Object.fromEntries(view.snapshots.map((row) => [row.name, row]));
}

/**
 * The timeline of a build re-uploaded with byte-identical images before anything was decided: the
 * second build's shots read unchanged against the first's open shots, are carried and still await a
 * decision, and the one accept settles both builds. Afterwards the second build's shots read
 * approved earlier and the build passes. The approval machinery is right; the viewer used to show
 * the carried shot's identical previous image as "Main", so the reviewer saw no change to decide.
 */
describe("a re-upload before any decision settles with one accept", () => {
  const withChange: Shot[] = [
    { name: "home", png: white },
    { name: "about", png: red },
  ];

  test("build 2 carries build 1's pending change, and one accept on build 1 settles both", async () => {
    const ctx = await onMain();
    const first = await upload(ctx, onFeat(2, withChange));
    const second = await upload(ctx, onFeat(2, withChange));
    expect([first.status, second.status]).toEqual(["changes", "changes"]);

    const before = await viewOf(ctx, second);
    const firstAbout = (await viewOf(ctx, first))["about"];
    expect(before["about"]).toMatchObject({
      diffStatus: "unchanged",
      carriedFrom: firstAbout?.id,
      mainDiffStatus: "changed",
      reviewState: "pending",
      approvedEarlier: null,
    });
    expect(awaitsDecision(before["about"]!)).toBe(true);
    // The shot equal to main has nothing to decide.
    expect(awaitsDecision(before["home"]!)).toBe(false);

    expect(await decide(ctx, firstAbout!.id, "accepted")).toBe("passed");

    expect((await getBuild(ctx.db, ctx.projectId, first.id)).status).toBe("passed");
    expect((await getBuild(ctx.db, ctx.projectId, second.id)).status).toBe("passed");
    const after = await viewOf(ctx, second);
    expect(after["about"]?.approvedEarlier).toMatchObject({ buildId: first.id });
    expect(awaitsDecision(after["about"]!)).toBe(false);
  });

  test("the viewer is told which build each shot's left pane shows", async () => {
    const ctx = await onMain();
    const first = await upload(ctx, onFeat(2, withChange));
    const second = await upload(ctx, onFeat(2, withChange));
    const of = async (build: Build, name: string) =>
      baselineBuildOf(ctx.db, {
        projectId: ctx.projectId,
        snapshotId: (await viewOf(ctx, build))[name]!.id,
        defaultBranch: "main",
      });
    // Build 1 was compared with main's accepted shot; build 2 with build 1's open one.
    expect(await of(first, "about")).toMatchObject({ branch: "main", isDefaultBranch: true });
    expect(await of(second, "about")).toMatchObject({
      buildId: first.id,
      branch: "feat",
      isDefaultBranch: false,
    });
  });
});
