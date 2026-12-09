import { describe, expect, test } from "vitest";
import { reviewSnapshot } from "#/db/review";
import { type Shot, context, onlyShot, sha, upload } from "./test-builds";
import { type Run, ciProject, noDiff, run } from "./test-ci";
import { blocks, decide, rightHalf, white } from "./test-masked";

/**
 * A branch built before its parent added an ignore area, then rebased onto the parent: its own
 * previous shot is no longer what main shows it, so it is measured against the parent's accepted
 * shot, as a fresh branch would be. It passes when it declares the area or has the parent's bytes,
 * and is asked when it does neither. The same for a `server` project and a `ci` one.
 */

/** The parent's shot: a change outside its area, which it declares. */
const parentShot = { png: blocks(10), ignore: rightHalf };

/** What the rebased child sends, by case, how its build ends and whose shot it is measured against. */
const cases: [string, Pick<Shot, "png" | "ignore">, string, "parent" | "before"][] = [
  [
    "passes when it declares the area",
    { png: blocks(10, 40), ignore: rightHalf },
    "passed",
    "parent",
  ],
  ["passes when it has the parent's bytes", { png: blocks(10) }, "passed", "parent"],
  // Past the parent's area to main's shot, which its own previous shot already was.
  ["is asked when it does neither", { png: blocks(10, 40) }, "changes", "before"],
];

describe("a server branch rebased onto a parent with an area", () => {
  test.each(cases)("%s", async (_, sent, status, base) => {
    const ctx = await context();
    await upload(ctx, { branch: "main", commit: sha(1), shots: [{ png: white }] });
    const before = await upload(ctx, {
      branch: "feat/child",
      commit: sha(20),
      mergeBase: sha(1),
      shots: [{ png: white }],
    });
    expect(before.status).toBe("passed");
    const parent = await upload(ctx, {
      branch: "feat/x",
      commit: sha(10),
      mergeBase: sha(1),
      shots: [parentShot],
    });
    expect(parent.status).toBe("changes");
    await decide(ctx, parent, "accepted");
    const rebased = await upload(ctx, {
      branch: "feat/child",
      commit: sha(21),
      mergeBase: sha(10),
      ancestors: [sha(1)],
      shots: [sent],
    });
    expect(rebased.status).toBe(status);
    const against = { parent, before }[base];
    expect((await onlyShot(ctx, rebased)).baselineSnapshotId).toBe(
      (await onlyShot(ctx, against)).id,
    );
  });
});

describe("a ci branch rebased onto a parent with an area", () => {
  test.each(cases)("%s", async (_, sent, status, base) => {
    const held = await ciProject();
    const deps = { ...held.deps, diff: noDiff };
    const go = (spec: Run) => run(held, held.acme.token, spec, deps);
    await go({ branch: "main", commit: sha(1), png: white });
    const before = await go({
      branch: "feat/child",
      commit: sha(20),
      mergeBase: sha(1),
      png: white,
    });
    expect(before.build?.status).toBe("passed");
    const parent = await go({
      branch: "feat/x",
      commit: sha(10),
      mergeBase: sha(1),
      ...parentShot,
    });
    expect(parent.build?.status).toBe("changes");
    await reviewSnapshot(held.db, {
      projectId: held.acme.project.id,
      userId: held.acme.user.id,
      snapshotId: parent.row.id,
      state: "accepted",
    });
    const rebased = await go({
      branch: "feat/child",
      commit: sha(21),
      mergeBase: sha(10),
      ancestors: [sha(1)],
      ...sent,
    });
    expect(rebased.build).toMatchObject({ status, error: null });
    expect(rebased.row.baselineSnapshotId).toBe({ parent, before }[base].row.id);
  });
});
