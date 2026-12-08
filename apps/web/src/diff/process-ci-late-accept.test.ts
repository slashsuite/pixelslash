import { setTimeout } from "node:timers/promises";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { reviewSnapshot } from "#/db/review";
import { snapshots } from "#/db/schema";
import { sha } from "./test-builds";
import { type Held, begin, ciProject, noDiff, run, send } from "./test-ci";
import { blocks, white } from "./test-masked";

/**
 * A shot accepted and another of its build rejected, both during a `ci` upload: the rejected build is
 * read as it stood when the upload's build was opened, so neither decision moves the pick.
 */

const review = (held: Held, snapshotId: string, state: "accepted" | "rejected") =>
  reviewSnapshot(held.db, {
    projectId: held.acme.project.id,
    userId: held.acme.user.id,
    snapshotId,
    state,
  });

/** The id of the second shot a run sent (`beside`). */
async function besideOf(held: Held, buildId: string) {
  const [row] = await held.db
    .select({ id: snapshots.id })
    .from(snapshots)
    .where(and(eq(snapshots.buildId, buildId), eq(snapshots.name, "other")));
  if (!row) throw new Error("no second shot");
  return row.id;
}

/** Main's white shot, and a branch build with a changed shot and a new one, both undecided. */
async function twoOpen() {
  const held = await ciProject();
  const deps = { ...held.deps, diff: noDiff };
  const { token } = held.acme;
  const start = (spec: Parameters<typeof begin>[2]) => begin(held, token, spec, deps);
  const main = await send(await start({ branch: "main", commit: sha(1), png: white }));
  const first = { branch: "feat/x", commit: sha(10), mergeBase: sha(1), png: blocks(10) };
  const open = await run(held, token, { ...first, beside: "other" }, deps);
  expect(open.build?.status).toBe("changes");
  const other = await besideOf(held, open.id);
  return { held, start, main, open, other };
}

const child = { branch: "feat/child", commit: sha(20), mergeBase: sha(10), ancestors: [sha(1)] };
const again = { branch: "feat/x", commit: sha(11), mergeBase: sha(1), ancestors: [sha(10)] };

test("a parent's shot accepted, then its other rejected, leaves the child on main's shot", async () => {
  const { held, start, main, open, other } = await twoOpen();
  const begun = await start({ ...child, png: white });
  expect(begun.pick.baseline?.id).toBe(main.row.id);
  await review(held, open.row.id, "accepted");
  await review(held, other, "rejected");
  const sent = await send(begun);
  expect(sent.build).toMatchObject({ status: "passed", error: null });
  expect(sent.row.baselineSnapshotId).toBe(main.row.id);
});

test("a parent's shot accepted before the upload stays the pick when it is accepted again", async () => {
  const { held, start, open, other } = await twoOpen();
  await review(held, open.row.id, "accepted");
  await setTimeout(2);
  const begun = await start({ ...child, png: blocks(10) });
  expect(begun.pick.baseline?.id).toBe(open.row.id);
  await review(held, open.row.id, "accepted");
  await review(held, other, "rejected");
  const sent = await send(begun);
  expect(sent.build).toMatchObject({ status: "passed", error: null });
  expect(sent.row.baselineSnapshotId).toBe(open.row.id);
});

test("the branch's own previous shot, accepted during the upload, passes the same pixels", async () => {
  const { held, start, open, other } = await twoOpen();
  const begun = await start({ ...again, png: blocks(10) });
  expect(begun.pick.baseline?.id).toBe(open.row.id);
  await review(held, open.row.id, "accepted");
  await review(held, other, "rejected");
  const sent = await send(begun);
  expect(sent.build).toMatchObject({ status: "passed", error: null });
  expect(sent.row).toMatchObject({ baselineSnapshotId: open.row.id, carriedFrom: null });
});

test("the branch's older shot, accepted during the upload, is not what a new change is measured against", async () => {
  const { held, start, main, open, other } = await twoOpen();
  const second = await send(await start({ ...again, png: blocks(20) }));
  expect(second.row).toMatchObject({ diffStatus: "changed", baselineSnapshotId: main.row.id });
  const begun = await start({ ...again, commit: sha(12), png: white });
  expect(begun.pick.baseline?.id).toBe(second.row.id);
  await review(held, open.row.id, "accepted");
  await review(held, other, "rejected");
  const sent = await send(begun);
  expect(sent.build).toMatchObject({ status: "passed", error: null });
  expect(sent.row.baselineSnapshotId).toBe(main.row.id);
});
