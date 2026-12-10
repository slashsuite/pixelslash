import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test, vi } from "vitest";
import { setGithubRepo } from "#/db/orgs";
import * as refresh from "#/db/refresh-decided";
import { NotReviewableError } from "#/db/reviewable";
import { snapshots } from "#/db/schema";
import { context, sha, upload } from "#/diff/test-builds";
import { RED, shot } from "#/diff/test-shots";
import { syncCheckRuns } from "#/github/check-run";
import { fakeGithub, statusBody } from "#/github/test-github";
import { acceptBuildAs, reviewShotAs } from "./review-fns";

/**
 * The review server functions as the app runs them (`fns.ts` only adds the signed-in user and the
 * deployment's GitHub), against a stand-in GitHub: a decision the server saved always reaches the
 * PR's commit status.
 */

// Only to make the step after the committed write throw; it runs the real one otherwise.
vi.mock("#/db/refresh-decided", async (original) => {
  const actual = await original<typeof refresh>();
  return { ...actual, refreshDecided: vi.fn(actual.refreshDecided) };
});

afterEach(() => vi.mocked(refresh.refreshDecided).mockClear());

/** What the reviewer reads when the build left its verdict mid-decision. */
const LEFT = "build is pending: only a diffed build can be reviewed";

const block = { x: 8, y: 8, w: 12, h: 12, rgb: RED };

/** A feature build with two changed shots on `acme/web`, and the sync the app would run. */
async function twoChanges() {
  const ctx = await context();
  const github = fakeGithub();
  await setGithubRepo(ctx.db, ctx.userId, ctx.projectId, "acme/web");
  const checkRuns = { app: null, token: github.token(), publicUrl: "https://pixelslash.test" };
  const sync = (ids: string[]) => syncCheckRuns({ db: ctx.db, ...checkRuns }, ids);
  const names = ["home", "about"];
  await upload(ctx, {
    branch: "main",
    commit: sha(1),
    shots: names.map((name) => ({ name, png: shot() })),
  });
  const feature = await upload(ctx, {
    branch: "feature",
    commit: sha(2),
    mergeBase: sha(1),
    shots: names.map((name) => ({ name, png: shot({ blocks: [block] }) })),
  });
  expect(feature.status).toBe("changes");
  const shots = await ctx.db.select().from(snapshots).where(eq(snapshots.buildId, feature.id));
  const user = { id: ctx.userId };
  const at = (snapshotId: string) => ({
    projectId: ctx.projectId,
    snapshotId,
    state: "accepted" as const,
    next: true,
  });
  /** The newest commit status on the feature's commit. */
  const newest = () => {
    const calls = github.statusCalls().filter((c) => c.path.endsWith(sha(2)));
    const last = calls.at(-1);
    return last && statusBody(last.raw);
  };
  const posted = () => github.statusCalls().length;
  const shotId = (i: number) => shots[i]?.id ?? "none";
  return { ctx, feature, shots, shotId, user, at, sync, newest, posted };
}

describe("a decision from the review page", () => {
  test("two per-shot accepts pass a two-change build and its commit status", async () => {
    const w = await twoChanges();
    expect(w.shots).toHaveLength(2);
    await reviewShotAs(w.ctx.db, w.user, w.at(w.shotId(0)), w.sync);
    await reviewShotAs(w.ctx.db, w.user, w.at(w.shotId(1)), w.sync);
    const counts = await w.ctx.db
      .select({ state: snapshots.reviewState })
      .from(snapshots)
      .where(eq(snapshots.buildId, w.feature.id));
    expect(counts.filter((c) => c.state === "accepted")).toHaveLength(2);
    expect(w.newest()).toEqual({
      state: "success",
      context: "PixelSlash",
      description: "All changes accepted",
      target_url: `https://pixelslash.test/projects/${w.ctx.projectId}/builds/${w.feature.id}`,
    });
  });

  test("a per-shot accept whose later step throws still syncs the build, and still fails", async () => {
    const w = await twoChanges();
    const before = w.posted();
    vi.mocked(refresh.refreshDecided).mockRejectedValueOnce(new NotReviewableError("pending"));
    await expect(reviewShotAs(w.ctx.db, w.user, w.at(w.shotId(0)), w.sync)).rejects.toThrow(LEFT);
    // The write committed, so GitHub hears of it.
    expect(w.posted()).toBeGreaterThan(before);
    expect(w.newest()?.target_url).toContain(w.feature.id);
  });

  test("an accept-all whose later step throws still syncs the build, and still fails", async () => {
    const w = await twoChanges();
    const before = w.posted();
    vi.mocked(refresh.refreshDecided).mockRejectedValueOnce(new NotReviewableError("pending"));
    const data = { projectId: w.ctx.projectId, buildId: w.feature.id };
    await expect(acceptBuildAs(w.ctx.db, w.user, data, w.sync)).rejects.toThrow(LEFT);
    expect(w.posted()).toBeGreaterThan(before);
    expect(w.newest()?.target_url).toContain(w.feature.id);
  });

  test("a refused decision syncs nothing", async () => {
    const w = await twoChanges();
    const before = w.posted();
    const missing = { ...w.at("missing"), projectId: w.ctx.projectId };
    await expect(reviewShotAs(w.ctx.db, w.user, missing, w.sync)).rejects.toThrow(/not found/i);
    expect(w.posted()).toBe(before);
  });
});
