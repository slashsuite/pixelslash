import { describe, expect, test } from "vitest";
import { reviewSnapshot } from "#/db/review";
import { sha } from "./test-builds";
import { type Held, type Run, ciProject, noDiff, run } from "./test-ci";
import { blocks, everywhere, rightHalf, white } from "./test-masked";

/**
 * A `ci` project's masked match: a shot `unchanged` against its baseline only through an area it
 * does not declare is measured against main by the CLI too, so the change the area hid is asked about.
 */

const accept = (held: Held, snapshotId: string) =>
  reviewSnapshot(held.db, {
    projectId: held.acme.project.id,
    userId: held.acme.user.id,
    snapshotId,
    state: "accepted",
  });

const onBranch = (commit: number) => ({ branch: "feat/x", commit: sha(commit), mergeBase: sha(1) });

/** A build of `feat/child`, stacked on the parent's commit. */
const child = (commit: number) => ({
  branch: "feat/child",
  commit: sha(commit),
  mergeBase: sha(10),
  ancestors: [sha(1)],
});

async function project() {
  const held = await ciProject();
  const deps = { ...held.deps, diff: noDiff };
  const go = (spec: Run) => run(held, held.acme.token, spec, deps);
  return { held, go };
}

/** Main's shot at sha(1) (none when `main` is false), and the parent's with the area, accepted. */
async function acceptedParent({ png = white, main = true } = {}) {
  const { held, go } = await project();
  const onMain = main ? await go({ branch: "main", commit: sha(1), png: white }) : null;
  const parent = await go({ ...onBranch(10), png, ignore: everywhere });
  await accept(held, parent.row.id);
  return { held, go, onMain, parent };
}

test("a change only the branch's accepted area hid is asked about", async () => {
  const { held, go } = await project();
  const main = await go({ branch: "main", commit: sha(1), png: white });
  const first = await go({ ...onBranch(10), png: blocks(10), ignore: rightHalf });
  expect(first.build?.status).toBe("changes");
  await accept(held, first.row.id);
  const second = await go({ ...onBranch(11), png: blocks(10, 40) });
  expect(second.measured.map((r) => [r.baselineId, r.status, r.against])).toEqual([
    [first.row.id, "unchanged", undefined],
    [main.row.id, "changed", "main"],
  ]);
  expect(second.row).toMatchObject({
    diffStatus: "unchanged",
    baselineSnapshotId: first.row.id,
    mainBaselineSnapshotId: main.row.id,
    mainDiffStatus: "changed",
    carriedFrom: second.row.id,
  });
  expect(second.build).toMatchObject({ status: "changes", error: null });
});

test("a shot that drops an area its own earlier shot declared passes when it matches main", async () => {
  const { go } = await project();
  const main = await go({ branch: "main", commit: sha(1), png: white });
  // Different from main only inside its own area.
  const first = await go({ ...onBranch(10), png: blocks(40), ignore: rightHalf });
  expect(first.build?.status).toBe("passed");
  const second = await go({ ...onBranch(11), png: white });
  expect(second.measured.map((r) => [r.baselineId, r.status, r.against])).toEqual([
    [first.row.id, "unchanged", undefined],
    [main.row.id, "unchanged", "main"],
  ]);
  expect(second.row).toMatchObject({
    mainBaselineSnapshotId: main.row.id,
    mainDiffStatus: "unchanged",
    carriedFrom: null,
  });
  expect(second.build).toMatchObject({ status: "passed", error: null });
});

test("a masked match sent without its result against main errors the build, by name", async () => {
  const { held, go } = await project();
  const main = await go({ branch: "main", commit: sha(1), png: white });
  const first = await go({ ...onBranch(10), png: blocks(10), ignore: rightHalf });
  await accept(held, first.row.id);
  // What a CLI from before this rule sends: its result against the baseline alone.
  const older = (sent: { baselineId: string }[]) => sent.filter((r) => r.baselineId !== main.row.id);
  const second = await go({ ...onBranch(11), png: blocks(10, 40), tamper: older as Run["tamper"] });
  expect(second.build?.status).toBe("errored");
  expect(second.build?.error).toContain("pricing (64x48, light)");
  expect(second.build?.error).toContain("re-run the CI job with the latest CLI");
  expect(second.row.diffError).toContain(`no result against main's shot ${main.row.id}`);
});

describe("a ci child that does not declare the accepted parent's area is asked", () => {
  test("against the default branch's shot", async () => {
    const { go, onMain, parent } = await acceptedParent();
    const build = await go({ ...child(20), png: blocks(10) });
    expect(build.build?.status).toBe("changes");
    expect(build.row).toMatchObject({
      diffStatus: "unchanged",
      baselineSnapshotId: parent.row.id,
      mainDiffStatus: "changed",
      mainBaselineSnapshotId: onMain?.row.id,
      carriedFrom: build.row.id,
    });
  });

  test("as new when the default branch never held the key", async () => {
    const { go, parent } = await acceptedParent({ main: false });
    const build = await go({ ...child(20), png: blocks(10) });
    expect(build.measured).toHaveLength(1);
    expect(build.build?.status).toBe("changes");
    expect(build.row).toMatchObject({ baselineSnapshotId: parent.row.id, mainDiffStatus: "new" });
  });
});

describe("a ci child passes without being asked", () => {
  test("when it declares the area itself", async () => {
    const { go, parent } = await acceptedParent();
    const build = await go({ ...child(20), png: blocks(10), ignore: everywhere });
    expect(build.measured).toHaveLength(1);
    expect(build.build?.status).toBe("passed");
    expect(build.row.mainBaselineSnapshotId).toBe(parent.row.id);
  });

  test("when it has the accepted shot's exact bytes", async () => {
    // Not main's bytes, so only the accept can pass it.
    const { go, parent } = await acceptedParent({ png: blocks(30) });
    const build = await go({ ...child(20), png: blocks(30) });
    expect(build.build?.status).toBe("passed");
    expect(build.row.mainBaselineSnapshotId).toBe(parent.row.id);
  });
});
