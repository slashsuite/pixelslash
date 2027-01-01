import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { markFlaky } from "#/db/flakes";
import { setDiffLocation } from "#/db/orgs";
import { builds, snapshots } from "#/db/schema";
import { unchangedShots } from "#/db/schema-unchanged-shots";
import { sha } from "#/diff/test-builds";
import { CHANGED, PLAIN, world } from "#/github/test-world";
import { must } from "#/test/must";
import { call, newBuild } from "./test-support";

/** `reuseCommit`: a merged commit's build, made from the build its pull request passed with. */

type World = Awaited<ReturnType<typeof world>>;
const HEAD = sha(2);
const MERGED = sha(3);

const reuse = (w: World, fields: Record<string, unknown> = {}) =>
  call(
    w.deps,
    "POST /api/v1/builds",
    w.acme.token,
    newBuild({ commitSha: MERGED, branch: "main", clientDiff: true, reuseCommit: HEAD, ...fields }),
  );

/** A main build of the plain shot, and a pull request's head that changes it. */
async function changedHead() {
  const w = await world();
  await w.finalise({ commit: sha(1), branch: "main", png: PLAIN });
  const head = await w.finalise({
    commit: HEAD,
    branch: "feat/x",
    mergeBase: sha(1),
    png: CHANGED,
  });
  return { w, head };
}

async function acceptedHead() {
  const { w, head } = await changedHead();
  await w.decide(head.id, "accepted");
  return { w, head };
}

const nextBranch = (w: World, png: typeof PLAIN) =>
  w.finalise({ commit: sha(4), branch: "feat/y", mergeBase: MERGED, ancestors: [sha(1)], png });

/** What a refused reuse answers, and how many builds it left at the merged commit: none. */
async function refusal(w: World) {
  const res = await reuse(w);
  const { error }: { error: string } = await res.json();
  const made = await w.db.select().from(builds).where(eq(builds.commitSha, MERGED));
  return { status: res.status, error, made: made.length };
}

const refusedFor = (error: string) => ({ status: 409, error, made: 0 });

test("a passed head's shots become main's baselines, with no shot sent", async () => {
  const { w, head } = await acceptedHead();
  const res = await reuse(w);
  expect(res.status).toBe(201);
  const made: { id: string; status: string } = await res.json();
  expect(made.status).toBe("passed");
  expect(await w.buildRow(made.id)).toMatchObject({
    status: "passed",
    branch: "main",
    changedShots: 0,
  });
  expect((await w.buildRow(made.id))?.decidedAt).toBeInstanceOf(Date);
  const [row] = await w.db.select().from(snapshots).where(eq(snapshots.buildId, head.id));
  const entries = await w.db
    .select()
    .from(unchangedShots)
    .where(eq(unchangedShots.buildId, made.id));
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ baselineSnapshotId: row?.id, reviewState: "accepted" });
  expect(entries[0]?.reviewedAt).toBeInstanceOf(Date);
  // The next branch is compared with the merged change, not with the main build before it.
  expect((await nextBranch(w, CHANGED)).body.status).toBe("passed");
});

test("a head whose shots were all unchanged is reused through the rows they stand on", async () => {
  const w = await world();
  const main = await w.finalise({ commit: sha(1), branch: "main", png: PLAIN });
  await w.finalise({ commit: HEAD, branch: "feat/x", mergeBase: sha(1), png: PLAIN });
  expect((await reuse(w)).status).toBe(201);
  // A second merge reuses the first one's build: entries never point at entries.
  const again = await reuse(w, { commitSha: sha(5), reuseCommit: MERGED });
  const { id }: { id: string } = await again.json();
  const [entry] = await w.db.select().from(unchangedShots).where(eq(unchangedShots.buildId, id));
  const held = await w.db.select({ id: snapshots.id }).from(snapshots);
  expect(held.map((r) => r.id)).toContain(entry?.baselineSnapshotId);
  expect(await w.buildRow(main.id)).toMatchObject({ status: "passed" });
  expect((await nextBranch(w, CHANGED)).body.status).toBe("changes");
});

test("a head that waits for review, or has no build, is refused and nothing is made", async () => {
  const { w } = await changedHead();
  expect(await refusal(w)).toEqual(
    refusedFor(`the build at ${HEAD.slice(0, 7)} is changes: only a passed build is reused`),
  );
  const none = await world();
  expect(await refusal(none)).toEqual(refusedFor(`no build at ${HEAD.slice(0, 7)} to reuse`));
});

test("the newest build at the commit decides", async () => {
  const { w } = await acceptedHead();
  const late = await w.finalise({
    commit: HEAD,
    branch: "feat/z",
    mergeBase: sha(1),
    png: CHANGED,
  });
  await w.db.update(builds).set({ status: "errored" }).where(eq(builds.id, late.id));
  expect(await refusal(w)).toEqual(
    refusedFor(`the build at ${HEAD.slice(0, 7)} is errored: only a passed build is reused`),
  );
});

test("a skipped run holds no shots to reuse", async () => {
  const w = await world();
  await reuse(w, { commitSha: HEAD, branch: "feat/x", reuseCommit: undefined, skipped: true });
  expect(await refusal(w)).toEqual(
    refusedFor(`the build at ${HEAD.slice(0, 7)} holds no shots to reuse`),
  );
});

test("a skipped flaky shot nobody decided does not become a baseline", async () => {
  const { w, head } = await changedHead();
  const [row] = await w.db.select().from(snapshots).where(eq(snapshots.buildId, head.id));
  const at = { projectId: w.acme.project.id, userId: w.acme.user.id, snapshotId: must(row).id };
  await markFlaky(w.db, { ...at, note: "a clock" });
  await w.db.update(snapshots).set({ flakyPolicy: "skip" }).where(eq(snapshots.buildId, head.id));
  await w.db.update(builds).set({ status: "passed" }).where(eq(builds.id, head.id));
  expect(await refusal(w)).toEqual(
    refusedFor(`the build at ${HEAD.slice(0, 7)} holds no shots to reuse`),
  );
});

test.each([{ platform: "ios" as const }, { imageSize: null }])(
  "a head with a shot that needs its own row is refused: %o",
  async (field) => {
    const { w, head } = await acceptedHead();
    await w.db.update(snapshots).set(field).where(eq(snapshots.buildId, head.id));
    expect(await refusal(w)).toEqual(
      refusedFor(
        `the build at ${HEAD.slice(0, 7)} holds native or unsized shots, which are not reused`,
      ),
    );
  },
);

test("another subproject's build is not reused", async () => {
  const { w } = await acceptedHead();
  await w.addSubproject("e2e");
  expect((await reuse(w, { subproject: "e2e" })).status).toBe(409);
});

test("only the default branch's build is made this way, and the commit must be a SHA", async () => {
  const { w } = await acceptedHead();
  expect((await reuse(w, { branch: "feat/y" })).status).toBe(400);
  expect((await reuse(w, { reuseCommit: "main" })).status).toBe(400);
});

test("a ci project's old client is still refused", async () => {
  const { w } = await acceptedHead();
  await setDiffLocation(w.db, w.acme.user.id, w.acme.project.id, "ci");
  expect((await reuse(w, { clientDiff: undefined })).status).toBe(426);
  expect((await reuse(w)).status).toBe(201);
});
