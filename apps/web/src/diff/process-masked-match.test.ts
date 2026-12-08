import { setTimeout } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { approvedEarlier } from "#/db/approved-earlier";
import { type Build, getBuild } from "#/db/builds";
import { reviewSnapshot } from "#/db/review";
import { builds } from "#/db/schema";
import { OpenCarries } from "./open-carries";
import { stands } from "./stands";
import { begin, ciProject, noDiff, run, send } from "./test-ci";
import { type Ctx, type Shot, context, onlyShot, sha, upload } from "./test-builds";
import { RED, shot } from "./test-shots";

/**
 * A difference from main that only an earlier shot's ignore area hid is never passed unseen: not by
 * an accept of another change on the branch, and not by a branch stacked on it. Main holds the page
 * twice, the older shot with an ignore area over all of it and the newer with none.
 */

const white = shot();
const blocks = (...xs: number[]) =>
  shot({ blocks: xs.map((x) => ({ x, y: 20, w: 6, h: 6, rgb: RED })) });
const everywhere = [{ x: 0, y: 0, width: 64, height: 48 }];
/** Runs past the right edge, so the engine clips it. */
const rightHalf = [{ x: 32, y: 0, width: 64, height: 48 }];

const now = (ctx: Ctx, build: Build) => getBuild(ctx.db, ctx.projectId, build.id);
const decide = async (ctx: Ctx, build: Build, state: "accepted" | "rejected") =>
  reviewSnapshot(ctx.db, {
    projectId: ctx.projectId,
    userId: ctx.userId,
    snapshotId: (await onlyShot(ctx, build)).id,
    state,
  });

async function onMain() {
  const ctx = await context();
  const one = { branch: "main", commit: sha(1), shots: [{ png: white, ignore: everywhere }] };
  await upload(ctx, one);
  const two = { branch: "main", commit: sha(2), ancestors: [sha(1)], shots: [{ png: white }] };
  return { ctx, newer: await upload(ctx, two) };
}

/** A build of `feat/x` on main's newer commit. */
const onBranch = (ctx: Ctx, commit: number, sent: Shot) =>
  upload(ctx, {
    branch: "feat/x",
    commit: sha(commit),
    mergeBase: sha(2),
    ancestors: [sha(1)],
    shots: [sent],
  });

/**
 * The branch's first build, made on main's older commit: it passes. Its shot is a row of its own,
 * or with `held` is sent by hash and has none, so the branch's next shot is its own root.
 */
async function hiddenFirst(held = false) {
  const { ctx, newer } = await onMain();
  const first = await upload(ctx, {
    branch: "feat/x",
    commit: sha(10),
    mergeBase: sha(1),
    shots: [{ png: white, ignore: everywhere, held }],
  });
  expect(first.status).toBe("passed");
  return { ctx, newer, first };
}

describe("one branch", () => {
  test("accepting one change leaves a later, different one waiting", async () => {
    const { ctx } = await hiddenFirst();
    const second = await onBranch(ctx, 11, { png: blocks(10) });
    const third = await onBranch(ctx, 12, { png: blocks(40) });
    expect([second.status, third.status]).toEqual(["changes", "changes"]);
    await decide(ctx, second, "accepted");
    expect((await now(ctx, second)).status).toBe("passed");
    expect((await now(ctx, third)).status).toBe("changes");
    expect((await onlyShot(ctx, third)).reviewState).toBe("pending");
  });

  test("the same bytes again carry from the first, and one accept passes both", async () => {
    const { ctx } = await hiddenFirst();
    const second = await onBranch(ctx, 11, { png: blocks(10) });
    const again = await onBranch(ctx, 12, { png: blocks(10) });
    expect((await onlyShot(ctx, again)).carriedFrom).toBe((await onlyShot(ctx, second)).id);
    await decide(ctx, second, "accepted");
    expect((await now(ctx, second)).status).toBe("passed");
    expect((await now(ctx, again)).status).toBe("passed");
  });

  test("a change hidden only by an accepted shot's ignore area waits", async () => {
    const { ctx } = await onMain();
    const first = await onBranch(ctx, 10, { png: blocks(10), ignore: rightHalf });
    await decide(ctx, first, "accepted");
    const second = await onBranch(ctx, 11, { png: blocks(10, 40) });
    expect((await onlyShot(ctx, second)).diffStatus).toBe("unchanged");
    expect(second.status).toBe("changes");
    // The page does not call it approved either.
    expect((await approvedEarlier(ctx.db, second)).size).toBe(0);
    // Nor does the accept reach past that shot to a later one with its bytes.
    const third = await onBranch(ctx, 12, { png: blocks(10, 40) });
    expect(third.status).toBe("changes");
  });

  test("a change hidden only by an open shot's ignore area is not decided with it", async () => {
    const { ctx } = await onMain();
    const first = await onBranch(ctx, 10, { png: blocks(10), ignore: rightHalf });
    const second = await onBranch(ctx, 11, { png: blocks(10, 40) });
    expect([first.status, second.status]).toEqual(["changes", "changes"]);
    const pick = await onlyShot(ctx, first);
    const none = new OpenCarries([], { byKey: new Map(), removed: [], main: new Map() });
    // A resumed run keeps the result rather than measuring it again every time.
    const held = { shot: pick, carry: pick.id, accepted: undefined };
    expect(stands(await onlyShot(ctx, second), held, none)).toBe(true);
    await decide(ctx, first, "accepted");
    expect((await now(ctx, second)).status).toBe("changes");
  });

  test("a shot that matches main does not wait on an open shot's ignore area", async () => {
    const { ctx } = await onMain();
    await onBranch(ctx, 10, { png: blocks(10), ignore: rightHalf });
    const leftHalf = [{ x: 0, y: 0, width: 32, height: 48 }];
    const second = await onBranch(ctx, 11, { png: white, ignore: leftHalf });
    expect((await onlyShot(ctx, second)).mainDiffStatus).toBe("unchanged");
    expect(second.status).toBe("passed");
  });

  test("a branch that always declares the same ignore area is asked once", async () => {
    const { ctx } = await onMain();
    const first = await onBranch(ctx, 10, { png: blocks(10, 36), ignore: rightHalf });
    expect(first.status).toBe("changes");
    await decide(ctx, first, "accepted");
    const second = await onBranch(ctx, 11, { png: blocks(10, 44), ignore: rightHalf });
    expect((await onlyShot(ctx, second)).mainDiffStatus).toBe("changed");
    expect(second.status).toBe("passed");
    expect((await onBranch(ctx, 12, { png: blocks(10, 50), ignore: rightHalf })).status).toBe(
      "passed",
    );
  });
});

/** Decide the build's shot as `state` says; "pending" leaves it waiting. */
async function leave(ctx: Ctx, build: Build, state: "pending" | "accepted" | "rejected") {
  if (state !== "pending") await decide(ctx, build, state);
}

const UNDECIDED = [
  { state: "pending", held: false },
  { state: "rejected", held: false },
  { state: "pending", held: true },
  { state: "rejected", held: true },
] as const;

/** The parent's first shot passed and its second differs from main, decided as `state` says. */
async function parent(state: "pending" | "accepted" | "rejected", held = false) {
  const first = await hiddenFirst(held);
  const second = await onBranch(first.ctx, 11, { png: blocks(10) });
  expect(second.status).toBe("changes");
  await leave(first.ctx, second, state);
  return first;
}

/** A branch stacked on the parent's second commit, with that commit's pixels. */
const childOf = (ctx: Ctx) =>
  upload(ctx, {
    branch: "feat/child",
    commit: sha(20),
    mergeBase: sha(11),
    ancestors: [sha(10), sha(2), sha(1)],
    shots: [{ png: blocks(10) }],
  });

/** A branch at `commit` with the parent's pixels, stacked on `mergeBase`. */
const stacked = (ctx: Ctx, branch: string, commit: number, mergeBase: number) =>
  upload(ctx, {
    branch,
    commit: sha(commit),
    mergeBase: sha(mergeBase),
    ancestors: [sha(11), sha(10), sha(2), sha(1)],
    shots: [{ png: blocks(10) }],
  });

describe("a branch stacked on another", () => {
  test.each(UNDECIDED)(
    "the child waits while the parent's shot is $state (first shot without a row: $held)",
    async ({ state, held }) => {
      const { ctx, newer } = await parent(state, held);
      const child = await childOf(ctx);
      const main = (await onlyShot(ctx, newer)).id;
      expect({ status: child.status, ...(await onlyShot(ctx, child)) }).toMatchObject({
        status: "changes",
        baselineSnapshotId: main,
        mainBaselineSnapshotId: main,
      });
    },
  );

  test.each(UNDECIDED)(
    "a third branch waits too while the first's shot is $state (first shot without a row: $held)",
    async ({ state, held }) => {
      const { ctx } = await parent(state, held);
      const child = await childOf(ctx);
      const third = await stacked(ctx, "feat/grandchild", 30, 20);
      expect([child.status, third.status]).toEqual(["changes", "changes"]);
    },
  );

  test.each(UNDECIDED)(
    "a child waits beside one at the parent's own commit while the parent's shot is $state (first shot without a row: $held)",
    async ({ state, held }) => {
      const { ctx } = await parent(state, held);
      const sameCommit = await stacked(ctx, "feat/same-commit", 11, 10);
      const child = await childOf(ctx);
      expect([sameCommit.status, child.status]).toEqual(["changes", "changes"]);
    },
  );

  test.each(["pending", "rejected"] as const)(
    "a newer change on the parent does not clear its %s shot",
    async (state) => {
      const ctx = await context();
      const area = { png: white, ignore: rightHalf };
      await upload(ctx, { branch: "main", commit: sha(1), shots: [area] });
      const newer = await upload(ctx, { branch: "main", commit: sha(2), shots: [{ png: white }] });
      await upload(ctx, { branch: "feat/x", commit: sha(10), mergeBase: sha(1), shots: [area] });
      const second = await onBranch(ctx, 11, { png: blocks(40) });
      expect((await onlyShot(ctx, second)).diffStatus).toBe("unchanged");
      await leave(ctx, second, state);
      const third = await onBranch(ctx, 12, { png: blocks(10, 40) });
      expect((await onlyShot(ctx, third)).diffStatus).toBe("changed");
      const child = await upload(ctx, {
        branch: "feat/child",
        commit: sha(20),
        mergeBase: sha(12),
        ancestors: [sha(11), sha(10), sha(2), sha(1)],
        shots: [{ png: blocks(10, 40) }],
      });
      expect(child.status).toBe("changes");
      // Measured against main, not the parent's first shot, whose area hides the right half.
      expect((await onlyShot(ctx, child)).baselineSnapshotId).toBe((await onlyShot(ctx, newer)).id);
    },
  );

  test("the child passes once the parent's shot is accepted", async () => {
    const { ctx } = await parent("accepted");
    expect((await childOf(ctx)).status).toBe("passed");
  });

  test("a long-lived branch whose accepted shot retention deleted is still the baseline", async () => {
    const { ctx } = await onMain();
    const accepted = await onBranch(ctx, 10, { png: blocks(10) });
    await decide(ctx, accepted, "accepted");
    const later = await onBranch(ctx, 11, { png: blocks(10) });
    expect(later.status).toBe("passed");
    const { id } = await onlyShot(ctx, later);
    await ctx.db.delete(builds).where(eq(builds.id, accepted.id));
    const child = await childOf(ctx);
    expect(child.status).toBe("passed");
    expect((await onlyShot(ctx, child)).baselineSnapshotId).toBe(id);
  });
});

test("a ci build keeps its pick when the parent's shot is accepted during the upload", async () => {
  const held = await ciProject();
  const deps = { ...held.deps, diff: noDiff };
  const { token } = held.acme;
  const main = await run(held, token, { branch: "main", commit: sha(1), png: white }, deps);
  const onParent = { branch: "feat/x", mergeBase: sha(1), png: blocks(10) };
  await run(held, token, { ...onParent, commit: sha(10) }, deps);
  const carrier = await run(held, token, { ...onParent, commit: sha(11) }, deps);
  expect(carrier.row).toMatchObject({ diffStatus: "unchanged", reviewState: "pending" });
  const child = { branch: "feat/child", commit: sha(20), mergeBase: sha(11), png: blocks(10) };
  const spec = { ...child, ancestors: [sha(10), sha(1)] };
  const begun = await begin(held, token, spec, deps);
  expect(begun.pick.baseline?.id).toBe(main.row.id);
  const accept = () =>
    reviewSnapshot(held.db, {
      projectId: held.acme.project.id,
      userId: held.acme.user.id,
      snapshotId: carrier.row.id,
      state: "accepted",
    });
  await accept();
  const sent = await send(begun);
  expect(sent.build).toMatchObject({ status: "changes", error: null });
  expect(sent.row.baselineSnapshotId).toBe(main.row.id);
  // A build opened after the accept picks the parent's shot, and the same accept again moves nothing.
  await setTimeout(2);
  const next = await begin(held, token, { ...spec, branch: "feat/next", commit: sha(21) }, deps);
  expect(next.pick.baseline?.id).toBe(carrier.row.id);
  await accept();
  expect((await send(next)).row.baselineSnapshotId).toBe(carrier.row.id);
});
