import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { describe, expect, test } from "vitest";
import { call } from "#/api/test-support";
import { issueUserToken } from "#/db/tokens";
import { sha } from "#/diff/test-builds";
import type { GithubApp } from "./app";
import { syncCheckRuns } from "./check-run";
import { statusBody } from "./test-github";
import { CHANGED, PLAIN, world } from "./test-world";

/**
 * Two syncs of one commit's status can read in one order and post in the other, so the older state
 * reaches GitHub last and stays the commit's status. Each sync reads the state again after its post
 * and posts again while what it reads differs from what it posted.
 */

type World = Awaited<ReturnType<typeof world>>;

/** `inner`, but its first commit status post waits for `held`; `posting` resolves when it starts. */
function holdingFirstStatus(inner: GithubApp) {
  const held = Promise.withResolvers<void>();
  const posting = Promise.withResolvers<void>();
  let first = true;
  const app: GithubApp = {
    async request(repo, method, path, body) {
      if (method === "POST" && path.includes("/statuses/") && first) {
        first = false;
        posting.resolve();
        await held.promise;
      }
      return inner.request(repo, method, path, body);
    },
  };
  return { app, held, posting };
}

/** The status GitHub shows for the context: the newest one posted. */
const shown = (w: World) => {
  const last = w.github.statusCalls().at(-1);
  return last ? statusBody(last.raw) : undefined;
};

/** acme's project with subprojects a, b and c; main is plain, and each changes on sha(2). */
async function changedGroup() {
  const w = await world();
  const names = ["a", "b", "c"];
  const subs = await Promise.all(names.map((name) => w.addSubproject(name)));
  await inOrder(names, async (subproject) => {
    await w.finalise({ commit: sha(1), branch: "main", png: PLAIN, subproject });
    return true;
  });
  const changed = await Promise.all(
    names.map((subproject) =>
      w.finalise({ commit: sha(2), branch: "feat/x", mergeBase: sha(1), png: CHANGED, subproject }),
    ),
  );
  for (const build of changed) expect(build.body.status).toBe("changes");
  expect(shown(w)).toMatchObject({ state: "pending" });
  const [a, b, c] = changed.map((build, i) => ({ id: build.id, projectId: subs[i]?.id ?? "" }));
  if (!a || !b || !c) throw new Error("no builds");
  return { w, a, b, c };
}

describe("a commit status posted late is put right", () => {
  test("concurrent accept-all on sibling builds leaves success, not the first read's pending", async () => {
    const { w, a, b, c } = await changedGroup();
    const { app: slow, held, posting } = holdingFirstStatus(w.github.app({ timeoutMs: 50 }));
    const person = (await issueUserToken(w.db, w.acme.user.id, "laptop", null)).token;
    const fast = w.github.app({ timeoutMs: 50 });
    const acceptAll = (id: string, app: GithubApp) =>
      call(
        { ...w.deps, checkRuns: { app, token: null, publicUrl: "https://pixelslash.test/" } },
        `POST /api/v1/builds/${id}/accept-all`,
        person,
      );

    // a's accept reads the group (b and c still to review), then its post is held.
    const first = acceptAll(a.id, slow);
    await posting.promise;
    const rest = await Promise.all([acceptAll(b.id, fast), acceptAll(c.id, fast)]);
    for (const res of rest) expect(res.status).toBe(200);
    expect(shown(w)).toMatchObject({ state: "success", description: "All changes accepted" });
    held.resolve();
    expect((await first).status).toBe(200);

    expect(shown(w)).toMatchObject({ state: "success", description: "All changes accepted" });
    // The held post landed with what a read before b and c (still to review), then was put right.
    const posts = w.github.statusCalls().map((s) => statusBody(s.raw));
    expect(posts.at(-2)).toMatchObject({ state: "pending" });
  });

  test("a single-shot review on a sibling, while another's sync is held, leaves success", async () => {
    const { w, a, b, c } = await changedGroup();
    await w.sync(await w.decide(c.id, "accepted", c.projectId));
    const { app: slow, held, posting } = holdingFirstStatus(w.github.app({ timeoutMs: 50 }));
    const deps = { db: w.db, token: null, publicUrl: "https://pixelslash.test/" };

    const stale = syncCheckRuns(
      { ...deps, app: slow },
      await w.decide(a.id, "accepted", a.projectId),
    );
    await posting.promise;
    await w.sync(await w.decide(b.id, "accepted", b.projectId));
    held.resolve();
    await stale;

    expect(shown(w)).toMatchObject({ state: "success", description: "All changes accepted" });
  });

  test("a project with no subprojects: a finalize's sync held past the review still ends in success", async () => {
    const w = await world();
    await w.finalise({ commit: sha(1), branch: "main", png: PLAIN });
    const feature = await w.finalise({
      commit: sha(2),
      branch: "feat/x",
      mergeBase: sha(1),
      png: CHANGED,
    });
    const { app: slow, held, posting } = holdingFirstStatus(w.github.app({ timeoutMs: 50 }));
    const deps = { db: w.db, token: null, publicUrl: "https://pixelslash.test/" };

    // The finalize's sync reads "1 change to review", then its post is held while the review lands.
    const stale = syncCheckRuns({ ...deps, app: slow }, [feature.id]);
    await posting.promise;
    await w.sync(await w.decide(feature.id, "accepted"));
    expect(shown(w)).toMatchObject({ state: "success" });
    held.resolve();
    await stale;

    expect(shown(w)).toMatchObject({ state: "success", description: "All changes accepted" });
  });

  test("a sync whose state did not move posts once", async () => {
    const w = await world();
    await w.finalise({ commit: sha(1), branch: "main", png: PLAIN });
    const feature = await w.finalise({
      commit: sha(2),
      branch: "feat/x",
      mergeBase: sha(1),
      png: CHANGED,
    });
    const before = w.github.statusCalls().length;
    await w.sync(await w.decide(feature.id, "accepted"));
    expect(w.github.statusCalls().length - before).toBe(1);
  });
});
