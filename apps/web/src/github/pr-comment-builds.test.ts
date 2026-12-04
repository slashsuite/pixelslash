import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { createBuild } from "#/db/builds";
import { builds } from "#/db/schema";
import { headOf } from "./pr-comment-builds";
import { world } from "./test-world";

/** The PR's head as the comment reads it, when an older CI run's build arrives late. */

const FIRST = "a".repeat(40);
const OLD = "c".repeat(40);
const NEW = "d".repeat(40);
const PR = 7;

async function pullRequest() {
  const w = await world();
  const pr = { orgId: w.acme.org.id, repo: "acme/web", prNumber: PR };
  const open = (commitSha: string, ciRunId: number) =>
    createBuild(w.db, w.acme.project.id, {
      commitSha,
      branch: "feat/x",
      mergeBaseSha: "b".repeat(40),
      ancestorShas: [],
      prNumber: PR,
      ciRunId,
    });
  const end = (id: string, status: "passed" | "errored") =>
    w.db.update(builds).set({ status }).where(eq(builds.id, id));
  return { w, pr, open, end };
}

describe("headOf with a late build of an older run", () => {
  test("a late build ended as it opened does not take the head from a newer head still uploading", async () => {
    const { w, pr, open, end } = await pullRequest();
    await end(await open(FIRST, 99), "passed");
    // NEW (run 101) opens and is still uploading; OLD's late run 100 opens after and is ended.
    await open(NEW, 101);
    await end(await open(OLD, 100), "errored");
    // The head stays where the last verdict left it, not at the late build.
    expect(await headOf(w.db, pr)).toBe(FIRST);
  });

  test("a late build ended as it opened does not take the head from a newer head that finished", async () => {
    const { w, pr, open, end } = await pullRequest();
    await end(await open(NEW, 101), "passed");
    await end(await open(OLD, 100), "errored");
    expect(await headOf(w.db, pr)).toBe(NEW);
  });

  test("a newer run at an older commit (a force-push back) still moves the head", async () => {
    const { w, pr, open, end } = await pullRequest();
    await end(await open(NEW, 101), "passed");
    await end(await open(OLD, 102), "passed");
    expect(await headOf(w.db, pr)).toBe(OLD);
  });
});
