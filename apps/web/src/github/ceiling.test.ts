import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { emptyCounts } from "#/db/build-counts";
import type { GroupMember } from "#/db/commit-group";
import { type BuildStatus, builds } from "#/db/schema";
import { DiffCeilingError } from "#/diff/budget";
import { sha } from "#/diff/test-builds";
import { titleOf } from "./build-text";
import { groupState } from "./group";
import { groupBuild } from "./pr-comment-group";
import { statusBody } from "./test-github";
import { CHANGED, PLAIN, world } from "./test-world";

/**
 * A build stopped at the diff ceiling is resumed by the next finalise, so every GitHub surface reads
 * it as still diffing (pending, with the shots left), never as a failure. A real error still fails.
 */

type World = Awaited<ReturnType<typeof world>>;

/** The error a run that measured `measured` of `total` shots stores when it stops at the ceiling. */
const ceiling = (measured: number, total: number) =>
  new DiffCeilingError(measured, total, 13_600, 12_600).message;

const member = (name: string, status: BuildStatus, error: string | null = null): GroupMember => ({
  projectId: `id-${name}`,
  name,
  top: false,
  build: { id: `b-${name}`, projectId: `id-${name}`, status, error },
  counts: emptyCounts(),
});

/** Store `error` on the build as `errored`, as the diff does, and sync GitHub. */
async function erroredWith(w: World, buildId: string, error: string) {
  await w.db.update(builds).set({ status: "errored", error }).where(eq(builds.id, buildId));
  await w.sync([buildId]);
}

const lastStatus = (w: World) =>
  w.github
    .statusCalls()
    .map((c) => statusBody(c.raw))
    .at(-1);
const lastComment = (w: World) => [...w.github.comments().values()].at(-1) ?? "";

const ofPr = (
  png: Uint8Array<ArrayBuffer>,
  extra: { token?: string; subproject?: string } = {},
) => ({
  commit: sha(2),
  branch: "feat/x",
  mergeBase: sha(1),
  png,
  pr: 7,
  ...extra,
});

describe("the words for a build stopped at the diff ceiling", () => {
  test("its title says it is still diffing, with the shots left; a real error keeps its title", () => {
    const build = { id: "b", projectId: "p", status: "errored" as const, error: ceiling(2, 9) };
    expect(titleOf(build, emptyCounts())).toBe("Diffing the shots (7 left)");
    expect(titleOf({ ...build, error: "the diff ran out of time" }, emptyCounts())).toBe(
      "Build errored: the diff ran out of time",
    );
  });

  test("a group with one member at the ceiling is pending, with the shots left", () => {
    expect(groupState([member("a", "errored", ceiling(2, 9)), member("b", "passed")])).toEqual({
      state: "pending",
      description: "Diffing the shots (7 left)",
    });
  });

  test("several members at the ceiling add up their shots left, and outrank a waiting change", () => {
    const state = groupState([
      member("a", "errored", ceiling(2, 9)),
      member("b", "errored", ceiling(1, 4)),
      member("c", "changes"),
    ]);
    expect(state).toEqual({ state: "pending", description: "Diffing the shots (10 left)" });
  });

  test("a member that errored for any other reason still fails the group, beside a ceiling", () => {
    expect(groupState([member("a", "errored", "boom")]).state).toBe("failure");
    expect(
      groupState([member("a", "errored", ceiling(2, 9)), member("b", "errored", "boom")]),
    ).toEqual({ state: "failure", description: "b: Build errored: boom" });
  });

  test("the group's build in the PR comment ranks a ceiling as diffing, below a real error", () => {
    const stopped = groupBuild([member("a", "errored", ceiling(2, 9)), member("b", "changes")]);
    expect(titleOf({ id: "g", projectId: "g", ...stopped }, stopped.counts)).toBe(
      "Diffing the shots (7 left)",
    );
    const real = groupBuild([
      member("a", "errored", ceiling(2, 9)),
      member("b", "errored", "boom"),
    ]);
    expect(real).toMatchObject({ status: "errored", error: "b: boom" });
    expect(groupBuild([member("a", "errored", ceiling(2, 9)), member("b", "failed")]).status).toBe(
      "failed",
    );
  });
});

describe("GitHub while a build stopped at the diff ceiling waits to resume", () => {
  test("a plain project's status is pending, with the shots left; a real error fails it", async () => {
    const w = await world();
    await w.finalise({ commit: sha(1), branch: "main", png: PLAIN });
    const feature = await w.finalise(ofPr(CHANGED));
    await erroredWith(w, feature.id, ceiling(2, 9));
    expect(lastStatus(w)).toMatchObject({
      state: "pending",
      description: "Diffing the shots (7 left)",
    });
    expect(lastComment(w)).toContain("### PixelSlash: Diffing the shots (7 left)");
    expect(lastComment(w)).not.toContain("errored");

    await erroredWith(w, feature.id, "the diff ran out of time");
    expect(lastStatus(w)).toMatchObject({
      state: "failure",
      description: "Build errored: the diff ran out of time",
    });
  });

  test("a group with a subproject at the ceiling is pending, and its comment says still diffing", async () => {
    const w = await world();
    await w.addSubproject("a");
    const main = { commit: sha(1), branch: "main", png: PLAIN };
    await w.finalise(main);
    await w.finalise({ ...main, subproject: "a" });
    await w.finalise(ofPr(CHANGED));
    const sub = await w.finalise(ofPr(CHANGED, { subproject: "a" }));
    await erroredWith(w, sub.id, ceiling(2, 9));

    expect(lastStatus(w)).toMatchObject({
      state: "pending",
      description: "Diffing the shots (7 left)",
    });
    const body = lastComment(w);
    expect(body).toContain("### PixelSlash: Diffing the shots (7 left)");
    expect(body).toContain("- a: [Diffing the shots (7 left)]");
    expect(body).not.toContain("errored");
  });

  test("a multi-project comment lists a ceiling build under still diffing, not as errored", async () => {
    const w = await world();
    const docs = await w.linkProject("docs", "acme/web");
    const main = { commit: sha(1), branch: "main", png: PLAIN };
    await w.finalise(main);
    await w.finalise({ ...main, token: docs });
    await w.finalise(ofPr(CHANGED));
    const theirs = await w.finalise(ofPr(CHANGED, { token: docs }));
    await erroredWith(w, theirs.id, ceiling(2, 9));

    const body = lastComment(w);
    expect(body).toContain("### PixelSlash: 1 change to review in 1 of 2 projects");
    expect(body).toContain("Still diffing: docs.");
    expect(body).not.toContain("errored");
    expect(body).not.toContain("#### docs");
  });
});
