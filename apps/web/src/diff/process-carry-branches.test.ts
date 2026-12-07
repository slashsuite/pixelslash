import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { getBuild } from "#/db/builds";
import type { SentFlake } from "#/db/flakes";
import { reviewSnapshot } from "#/db/review";
import { snapshots } from "#/db/schema";
import { type Ctx, type Shot, context, onlyShot, sha, upload } from "./test-builds";
import { RED, shot } from "./test-shots";

/**
 * Two branches never share one review group: a decision on one branch's change settles neither
 * another branch's nor a build of main. In each case main holds two shots of the page, and a
 * branch's second shot is unchanged against the older one and changed against the newer.
 */

const white = shot();
/** 2x1 is within the threshold of white; two of them, or one 2x2, are a change. */
const half = (x: number, y: number) => ({ x, y, w: 2, h: 1, rgb: RED });
const drift = shot({ blocks: [half(8, 8)] });
const block = (x: number) => shot({ blocks: [{ x, y: 20, w: 6, h: 6, rgb: RED }] });
const ignore = [{ x: 0, y: 0, width: 64, height: 48 }];

const flake: SentFlake = {
  record: { runs: 3, differed: [2], regions: [], engineVersion: "0.1.0", policy: "review" },
  captures: [{ run: 2, png: shot().buffer }],
};

const onMain = (commit: number, sent: Shot) => ({
  branch: "main",
  commit: sha(commit),
  ancestors: Array.from({ length: commit - 1 }, (_, i) => sha(commit - 1 - i)),
  shots: [sent],
});

type Case = {
  name: string;
  main: [Shot, Shot];
  /** Main's commit under each branch's first build, and the first build's shot. */
  from: number;
  first: Shot;
  /** The commits under the second build's merge-base. */
  ancestors: string[];
  x: Shot;
  y: Shot;
};

const ignored = {
  main: [{ png: white, ignore }, { png: white }] satisfies [Shot, Shot],
  from: 1,
  // Sent by hash, so it has no row and goes by the id of main's shot.
  first: { png: white, ignore, held: true },
  x: { png: block(10) },
  y: { png: block(40) },
};

const CASES: Case[] = [
  {
    name: "main drifted under an open flake",
    main: [{ png: white }, { png: drift, flaky: "review", flake }],
    from: 2,
    first: { png: drift },
    ancestors: [sha(1)],
    x: { png: shot({ blocks: [half(30, 30)] }) },
    y: { png: shot({ blocks: [half(50, 20)] }) },
  },
  { name: "main dropped an ignore area", ancestors: [sha(1)], ...ignored },
  {
    name: "main dropped an ignore area and the older shot is out of reach",
    ancestors: [],
    ...ignored,
  },
];

/** One branch's two builds; gives the second. */
async function branch(ctx: Ctx, { from, first, ancestors }: Case, at: number, second: Shot) {
  const name = `feat/${at}`;
  const base = { branch: name, mergeBase: sha(from), ancestors: [] };
  await upload(ctx, { ...base, commit: sha(at), shots: [first] });
  return upload(ctx, {
    branch: name,
    commit: sha(at + 1),
    mergeBase: sha(2),
    ancestors,
    shots: [second],
  });
}

describe.each(CASES)("two branches with different changes: $name", (how) => {
  test.each(["accepted", "rejected"] as const)(
    "one %s leaves the other and main's build as they were",
    async (state) => {
      const ctx = await context();
      const older = await upload(ctx, onMain(1, how.main[0]));
      await upload(ctx, onMain(2, how.main[1]));
      const x = await branch(ctx, how, 10, how.x);
      const y = await branch(ctx, how, 20, how.y);
      expect([x.status, y.status]).toEqual(["changes", "changes"]);
      await reviewSnapshot(ctx.db, {
        userId: ctx.userId,
        projectId: ctx.projectId,
        snapshotId: (await onlyShot(ctx, x)).id,
        state,
      });
      expect((await getBuild(ctx.db, ctx.projectId, y.id)).status).toBe("changes");
      expect((await onlyShot(ctx, y)).reviewState).toBe("pending");
      expect((await getBuild(ctx.db, ctx.projectId, older.id)).status).toBe("passed");
      expect((await onlyShot(ctx, older)).reviewState).toBe("accepted");
    },
  );
});

test("a shot that is its own root is carried by the branch's next build, and one accept settles both", async () => {
  const ctx = await context();
  await upload(ctx, onMain(1, ignored.main[0]));
  await upload(ctx, onMain(2, ignored.main[1]));
  const how = { name: "", ancestors: [], ...ignored };
  const second = await branch(ctx, how, 10, how.x);
  const root = await onlyShot(ctx, second);
  expect(root).toMatchObject({ diffStatus: "unchanged", carriedFrom: root.id });
  const third = await upload(ctx, {
    branch: "feat/10",
    commit: sha(12),
    mergeBase: sha(2),
    shots: [how.x],
  });
  const carrier = await onlyShot(ctx, third);
  expect(carrier.carriedFrom).toBe(root.id);
  await reviewSnapshot(ctx.db, {
    userId: ctx.userId,
    projectId: ctx.projectId,
    snapshotId: carrier.id,
    state: "accepted",
  });
  expect((await getBuild(ctx.db, ctx.projectId, second.id)).status).toBe("passed");
  expect((await getBuild(ctx.db, ctx.projectId, third.id)).status).toBe("passed");
});

test("the default branch is compared with its previous shot while a flaky shot is open", async () => {
  const ctx = await context();
  await upload(ctx, onMain(1, { png: white }));
  const second = await upload(ctx, onMain(2, { png: drift, flaky: "review", flake }));
  const held = await onlyShot(ctx, second);
  expect(held).toMatchObject({ diffStatus: "unchanged", reviewState: "pending" });
  const further = shot({ blocks: [half(8, 8), half(8, 9)] });
  const third = await upload(ctx, onMain(3, { png: further }));
  expect(await onlyShot(ctx, third)).toMatchObject({
    diffStatus: "unchanged",
    baselineSnapshotId: held.id,
  });
});

test("a main shot whose own root is deleted is not the root of two branches", async () => {
  const ctx = await context();
  const older = await upload(ctx, onMain(1, ignored.main[0]));
  await upload(ctx, onMain(2, ignored.main[1]));
  // A flaky shot settled on main keeps the id of the one it repeated after retention deletes that.
  await ctx.db
    .update(snapshots)
    .set({ carriedFrom: "gone" })
    .where(eq(snapshots.buildId, older.id));
  const how = { name: "", ancestors: [], ...ignored };
  const x = await onlyShot(ctx, await branch(ctx, how, 10, how.x));
  const y = await onlyShot(ctx, await branch(ctx, how, 20, how.y));
  expect([x.carriedFrom, y.carriedFrom]).toEqual([x.id, y.id]);
});
