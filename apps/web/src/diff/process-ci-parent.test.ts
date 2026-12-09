import { setTimeout } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { reviewSnapshot } from "#/db/review";
import { builds, snapshots } from "#/db/schema";
import { sha } from "./test-builds";
import { type Held, begin, ciProject, noDiff, run, send } from "./test-ci";
import { blocks, everywhere, white } from "./test-masked";

/**
 * A `ci` build stacked on another branch: a decision on that branch's unchanged shot during the upload
 * does not move the pick `POST /baselines` gave, which the finalise makes again.
 */

const review = (held: Held, snapshotId: string, state: "accepted" | "rejected") =>
  reviewSnapshot(held.db, {
    projectId: held.acme.project.id,
    userId: held.acme.user.id,
    snapshotId,
    state,
  });

const onParent = { branch: "feat/x", mergeBase: sha(1), png: blocks(10) };
const onChild = {
  branch: "feat/child",
  commit: sha(20),
  mergeBase: sha(11),
  ancestors: [sha(10), sha(1)],
  png: blocks(10),
};

test("a ci build keeps its pick when the parent's carried shot is accepted during the upload", async () => {
  const held = await ciProject();
  const deps = { ...held.deps, diff: noDiff };
  const { token } = held.acme;
  const main = await run(held, token, { branch: "main", commit: sha(1), png: white }, deps);
  await run(held, token, { ...onParent, commit: sha(10) }, deps);
  const carrier = await run(held, token, { ...onParent, commit: sha(11) }, deps);
  expect(carrier.row).toMatchObject({ diffStatus: "unchanged", reviewState: "pending" });
  const begun = await begin(held, token, onChild, deps);
  expect(begun.pick.baseline?.id).toBe(main.row.id);
  const accept = () => review(held, carrier.row.id, "accepted");
  await accept();
  const sent = await send(begun);
  expect(sent.build).toMatchObject({ status: "changes", error: null });
  expect(sent.row.baselineSnapshotId).toBe(main.row.id);
  // A build opened after the accept picks the parent's shot, and the same accept again moves nothing.
  await setTimeout(2);
  const next = await begin(held, token, { ...onChild, branch: "feat/next", commit: sha(21) }, deps);
  expect(next.pick.baseline?.id).toBe(carrier.row.id);
  await accept();
  expect((await send(next)).row.baselineSnapshotId).toBe(carrier.row.id);
});

test("a ci build keeps main's shot when the parent's carried shot is rejected during the upload", async () => {
  const held = await ciProject();
  const deps = { ...held.deps, diff: noDiff };
  const { token } = held.acme;
  const main = await run(held, token, { branch: "main", commit: sha(1), png: white }, deps);
  await run(held, token, { ...onParent, commit: sha(10) }, deps);
  const carrier = await run(held, token, { ...onParent, commit: sha(11) }, deps);
  expect(carrier.row.carriedFrom).not.toBeNull();
  const begun = await begin(held, token, onChild, deps);
  expect(begun.pick.baseline?.id).toBe(main.row.id);
  await review(held, carrier.row.id, "rejected");
  const sent = await send(begun);
  expect(sent.build).toMatchObject({ status: "changes", error: null });
  expect(sent.row.baselineSnapshotId).toBe(main.row.id);
});

test("a ci build keeps the parent's older shot when its settled one is rejected during the upload", async () => {
  const held = await ciProject();
  const deps = { ...held.deps, diff: noDiff };
  const { token } = held.acme;
  const main = await run(held, token, { branch: "main", commit: sha(1), png: white }, deps);
  const first = await run(held, token, { ...onParent, commit: sha(10) }, deps);
  await review(held, first.row.id, "accepted");
  const second = await run(held, token, { ...onParent, commit: sha(11), beside: "other" }, deps);
  expect(second.build?.status).toBe("changes");
  expect(second.row).toMatchObject({ diffStatus: "unchanged", carriedFrom: null });
  // The accept counts for a build opened after it.
  await setTimeout(2);
  const begun = await begin(held, token, onChild, deps);
  expect(begun.pick.baseline?.id).toBe(first.row.id);
  await review(held, second.row.id, "rejected");
  const sent = await send(begun);
  expect(sent.build).toMatchObject({ status: "passed", error: null });
  expect(sent.row.baselineSnapshotId).toBe(first.row.id);
  // A build opened after the rejection passes over the parent.
  await setTimeout(2);
  const next = await begin(held, token, { ...onChild, branch: "feat/next", commit: sha(21) }, deps);
  expect(next.pick.baseline?.id).toBe(main.row.id);
});

test("a ci build keeps the shot behind a masked match that is rejected during the upload", async () => {
  const held = await ciProject();
  const deps = { ...held.deps, diff: noDiff };
  const { token } = held.acme;
  const area = { png: white, ignore: everywhere };
  await run(held, token, { branch: "main", commit: sha(1), ...area }, deps);
  const main = { branch: "main", commit: sha(2), ancestors: [sha(1)], png: white };
  const newer = await run(held, token, main, deps);
  const first = await run(held, token, { ...onParent, commit: sha(10), ...area }, deps);
  expect(first.build?.status).toBe("passed");
  const rebased = { ...onParent, commit: sha(11), mergeBase: sha(2), ancestors: [sha(1)] };
  const second = await run(held, token, rebased, deps);
  expect(second.row).toMatchObject({ diffStatus: "unchanged", baselineSnapshotId: first.row.id });
  // As the server's diff leaves it: the project moved to `ci` later.
  const { id, buildId } = second.row;
  await held.db.update(snapshots).set({ carriedFrom: id }).where(eq(snapshots.id, id));
  await held.db.update(builds).set({ status: "changes" }).where(eq(builds.id, buildId));
  // The child declares the area, so it passes against the pick without main's shot.
  const child = { ...onChild, mergeBase: sha(10), ancestors: [sha(2), sha(1)], ignore: everywhere };
  const begun = await begin(held, token, child, deps);
  expect(begun.pick.baseline?.id).toBe(first.row.id);
  await review(held, second.row.id, "rejected");
  const sent = await send(begun);
  expect(sent.build).toMatchObject({ status: "passed", error: null });
  expect(sent.row.baselineSnapshotId).toBe(first.row.id);
  // A build opened after the rejection is measured against main.
  await setTimeout(2);
  const next = await begin(held, token, { ...child, branch: "feat/next", commit: sha(21) }, deps);
  expect(next.pick.baseline?.id).toBe(newer.row.id);
});
