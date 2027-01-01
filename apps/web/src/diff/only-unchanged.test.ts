import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { call, setup } from "#/api/test-support";
import { parseBatch } from "#/api/validate-batch";
import { getBuild } from "#/db/builds";
import { flagSnapshot } from "#/db/flags";
import { putHeldSnapshots } from "#/db/held-snapshots";
import { setDiffLocation } from "#/db/orgs";
import { reviewSnapshot } from "#/db/review";
import { builds, snapshots } from "#/db/schema";
import { unchangedShots } from "#/db/schema-unchanged-shots";
import { sha256Bytes } from "#/lib/crypto";
import { sha } from "./test-builds";
import { type Held, KEY, begin, branch, ciProject, noDiff, run, send } from "./test-ci";
import { blocks, white } from "./test-masked";

/**
 * `POST /builds/:id/snapshots/batch` with `onlyUnchanged`: the first request of an upload, which
 * stores the shots that are their baselines over again and leaves the rest to the client.
 */

type Png = Uint8Array<ArrayBuffer>;

async function settle(held: Held, begun: { id: string; meta: object }, shots: [string, Png][]) {
  const sent = shots.map(async ([name, png]) => ({
    ...begun.meta,
    name,
    sha256: await sha256Bytes(png.slice().buffer),
  }));
  const res = await call(
    held.deps,
    `POST /api/v1/builds/${begun.id}/snapshots/batch`,
    held.acme.token,
    JSON.stringify({ onlyUnchanged: true, snapshots: await Promise.all(sent) }),
  );
  expect(res.status).toBe(200);
  const body: { stored: number; missing: string[]; unchanged: number[] } = await res.json();
  return body;
}

async function finalise(held: Held, id: string, count: number) {
  const body = JSON.stringify({ snapshots: count });
  const deps = { ...held.deps, diff: noDiff };
  await call(deps, `POST /api/v1/builds/${id}/finalize`, held.acme.token, body);
  const [build] = await held.db.select().from(builds).where(eq(builds.id, id));
  return build;
}

const held = async (at: Held, id: string) => ({
  entries: (await at.db.select().from(unchangedShots).where(eq(unchangedShots.buildId, id)))
    .map((e) => e.name)
    .toSorted(),
  rows: (await at.db.select().from(snapshots).where(eq(snapshots.buildId, id))).map((r) => r.name),
});

const onMain = { branch: "main", commit: sha(1), png: white };

test.each([
  { where: "server", project: setup },
  { where: "ci", project: ciProject },
])(
  "a $where project stores only the shot its baseline is, and passes with no diff",
  async ({ project }) => {
    const at = await project();
    await run(at, at.acme.token, { ...onMain, beside: "other" });
    // The project holds `blocks(10)` too, from another branch.
    const elsewhere = { branch: "feat/y", commit: sha(9), mergeBase: sha(1), png: blocks(10) };
    await run(at, at.acme.token, elsewhere);
    const next = await begin(at, at.acme.token, branch(2, white));
    const unknown = await sha256Bytes(blocks(20).slice().buffer);
    const reply = await settle(at, next, [
      ["new", white],
      [KEY.name, blocks(20)],
      [KEY.name, white],
      ["other", blocks(10)],
    ]);
    // Of a key sent twice, only the place whose image was stored is named.
    expect(reply).toEqual({ stored: 1, missing: [unknown], unchanged: [2] });
    expect(await held(at, next.id)).toEqual({ entries: [KEY.name], rows: [] });
    // Asked again with an image that is not the baseline's, the entry stays until the shot is sent.
    expect(await settle(at, next, [[KEY.name, blocks(10)]])).toMatchObject({ unchanged: [] });
    expect(await held(at, next.id)).toEqual({ entries: [KEY.name], rows: [] });
    await settle(at, next, [["other", white]]);
    expect(await finalise(at, next.id, 2)).toMatchObject({ status: "passed", error: null });
    expect(await held(at, next.id)).toEqual({ entries: ["other", KEY.name], rows: [] });
  },
);

test("an entry written between another batch's decision and its row gives way to the row", async () => {
  const at = await ciProject();
  const { token } = at.acme;
  await run(at, token, { ...onMain, beside: "other" });
  await run(at, token, { branch: "feat/y", commit: sha(9), mergeBase: sha(1), png: blocks(10) });
  const next = await begin(at, token, branch(2, white));
  const sha256 = await sha256Bytes(blocks(10).slice().buffer);
  const { sent } = parseBatch({ snapshots: [{ ...next.meta, name: KEY.name, sha256 }] });
  const between = async () => {
    const shots: [string, Png][] = [KEY.name, "other"].map((name) => [name, white]);
    expect((await settle(at, next, shots)).stored).toBe(2);
  };
  const build = await getBuild(at.db, at.acme.project.id, next.id);
  await putHeldSnapshots({ db: at.db, hooks: { beforeEntries: between } }, build, sent);
  expect(await held(at, next.id)).toEqual({ entries: ["other"], rows: [KEY.name] });
});

test("a ci shot is not held on a baseline the server measured with the review UI's settings", async () => {
  const at = await setup();
  const { token, project, user } = at.acme;
  await run(at, token, onMain);
  await setDiffLocation(at.db, user.id, project.id, "ci");
  const next = await begin(at, token, branch(2, white));
  expect((await settle(at, next, [[KEY.name, white]])).unchanged).toEqual([]);
});

test("a ci build refused for a missing result counts the shots settled without a row", async () => {
  const at = await ciProject();
  const { token } = at.acme;
  await run(at, token, { ...onMain, beside: "other" });
  const next = await begin(at, token, { ...branch(2, blocks(10)), tamper: () => undefined });
  expect((await settle(at, next, [["other", white]])).unchanged).toEqual([0]);
  await send(next);
  expect((await finalise(at, next.id, 2))?.error).toContain("1 of 2 shots have no usable result");
});

test("a flag on the unchanged baseline does not make a ci result sent for it stale", async () => {
  const at = await ciProject();
  const { token, project, user } = at.acme;
  const first = await run(at, token, onMain);
  const again = await begin(at, token, { ...onMain, commit: sha(2) });
  expect((await settle(at, again, [[KEY.name, white]])).unchanged).toEqual([0]);
  expect(await finalise(at, again.id, 1)).toMatchObject({ status: "passed" });
  const spec = { branch: "feat/x", commit: sha(10), mergeBase: sha(2), png: blocks(10) };
  const next = await begin(at, token, spec);
  await flagSnapshot(at.db, {
    projectId: project.id,
    userId: user.id,
    snapshotId: `${again.id}~${first.row.id}`,
    kind: "missed",
    note: "",
    rect: null,
  });
  expect(await held(at, again.id)).toEqual({ entries: [], rows: [KEY.name] });
  expect((await send(next)).build).toMatchObject({ status: "changes", error: null });
});

const onParent = { branch: "feat/x", mergeBase: sha(1), png: blocks(10) };
const onChild = { branch: "feat/child", commit: sha(20), mergeBase: sha(11) };

const accept = (at: Held, snapshotId: string) =>
  reviewSnapshot(at.db, {
    projectId: at.acme.project.id,
    userId: at.acme.user.id,
    snapshotId,
    state: "accepted",
  });

test("a ci shot is read against the pick its finalise makes, not the parent's later accept", async () => {
  const at = await ciProject();
  const { token } = at.acme;
  const deps = { ...at.deps, diff: noDiff };
  await run(at, token, onMain, deps);
  await run(at, token, { ...onParent, commit: sha(10) }, deps);
  const carrier = await run(at, token, { ...onParent, commit: sha(11) }, deps);
  const child = { ...onChild, ancestors: [sha(10), sha(1)], png: blocks(10) };
  const begun = await begin(at, token, child, deps);
  await accept(at, carrier.row.id);
  const reply = await settle(at, begun, [[KEY.name, blocks(10)]]);
  expect(reply).toMatchObject({ stored: 0, unchanged: [] });
});

test("a ci build does not pass on an unchanged shot whose baseline moved before the finalise", async () => {
  const at = await ciProject();
  const { token } = at.acme;
  const deps = { ...at.deps, diff: noDiff };
  await run(at, token, onMain, deps);
  const parent = await run(at, token, { ...onParent, commit: sha(11) }, deps);
  const begun = await begin(at, token, { ...onChild, ancestors: [sha(1)], png: white }, deps);
  expect((await settle(at, begun, [[KEY.name, white]])).unchanged).toEqual([0]);
  await accept(at, parent.row.id);
  expect(await finalise(at, begun.id, 1)).toMatchObject({ status: "errored" });
});
