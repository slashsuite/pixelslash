import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { builds } from "#/db/schema";
import { sha } from "#/diff/test-builds";
import type { StatusBody } from "./check-run";
import { type Call, TEST_TOKEN } from "./test-github";
import { PLAIN, world } from "./test-world";

/** The commit status a token-only server posts (PS-235); the App posts the same (check-run.test.ts). */

const statusBodies = (calls: Call[]) => calls.map((c) => statusBody(c.raw));
const statusStates = (calls: Call[]) =>
  statusBodies(calls).map((b) => `${b.state} ${b.description}`);

/** A commit status as it was sent to GitHub; a body that is not one fails the test. */
function statusBody(raw: string): StatusBody {
  const sent: unknown = JSON.parse(raw);
  if (!isStatusBody(sent)) throw new Error(`not a commit status: ${raw}`);
  return sent;
}

const STATES: ReadonlySet<unknown> = new Set(["pending", "success", "failure"]);
const field = (x: object, key: string): unknown => Reflect.get(x, key);
const isStatusBody = (x: unknown): x is StatusBody =>
  typeof x === "object" &&
  x !== null &&
  STATES.has(field(x, "state")) &&
  typeof field(x, "context") === "string" &&
  typeof field(x, "description") === "string" &&
  ["string", "undefined"].includes(typeof field(x, "target_url"));

describe("the PixelSlash commit status (token, no App)", () => {
  test("a build with nothing changed goes pending, then success, on its own commit", async () => {
    const w = await world({ app: false, token: true });
    const main = await w.finalise({ commit: sha(1), branch: "main", png: PLAIN });

    expect(main.body.status).toBe("passed");
    const posts = w.github.statusCalls();
    expect(posts.map((c) => `${c.method} ${c.path}`)).toEqual([
      `POST /repos/acme/web/statuses/${sha(1)}`,
      `POST /repos/acme/web/statuses/${sha(1)}`,
    ]);
    expect(statusStates(posts)).toEqual(["pending Diffing the shots", "success No visual changes"]);
    const page = `https://pixelslash.test/projects/${w.acme.project.id}/builds/${main.id}`;
    expect(statusBodies(posts)[1]).toEqual({
      state: "success",
      context: "PixelSlash",
      description: "No visual changes",
      target_url: page,
    });
    // The token alone calls GitHub: no App traffic, no check run, nothing stored on the build.
    expect(w.github.calls.every((c) => c.auth === `Bearer ${TEST_TOKEN}`)).toBe(true);
    expect(w.github.checkRunCalls()).toEqual([]);
    expect((await w.buildRow(main.id))?.checkRunId).toBeNull();
  });

  test("an errored build is a failure, and the description names the error", async () => {
    const w = await world({ app: false, token: true });
    const main = await w.finalise({ commit: sha(1), branch: "main", png: PLAIN });
    await w.db
      .update(builds)
      .set({ status: "errored", error: "x".repeat(300) })
      .where(eq(builds.id, main.id));
    await w.sync([main.id]);
    const last = statusBodies(w.github.statusCalls()).at(-1);
    expect(last?.state).toBe("failure");
    expect(last?.description).toMatch(/^Build errored: x+$/);
    expect(last?.description.length).toBeLessThanOrEqual(140);
  });

  test("with neither configured, or no repo, GitHub is not called", async () => {
    await inOrder([{ app: false, token: false }, { repo: null }], async (setting) => {
      const w = await world({ app: false, token: true, ...setting });
      const main = await w.finalise({ commit: sha(1), branch: "main", png: PLAIN });
      expect(main.body.status).toBe("passed");
      expect(w.github.calls).toEqual([]);
      return true;
    });
  });
});
