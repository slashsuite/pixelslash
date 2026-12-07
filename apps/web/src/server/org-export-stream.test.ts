import { AsyncLocalStorage } from "node:async_hooks";
import { assert, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { exportOrg } from "#/db/org-export";
import { groupBuilds } from "#/db/org-export-read";
import { createOrg, createProject } from "#/db/orgs";
import { builds, snapshots } from "#/db/schema";
import { signInGithubUser } from "#/db/users";
import { testDb } from "#/test/store";
import { exportResponse } from "./org-export";
import { reportError } from "./sentry";

vi.mock("./sentry", () => ({ reportError: vi.fn() }));

/** The export of an org larger than one read group: what it parses to, and a read that fails midway. */

const NOW = new Date(Date.UTC(2026, 11, 1));
const PROJECTS = { a: 70, b: 0, c: 150, d: 1, e: 0 };
const VARIANT = { platform: "web", browser: "chromium", viewport: "1280x720", theme: "light" };

beforeEach(() => vi.mocked(reportError).mockClear());

/** An org of `PROJECTS` (name to build count), each build with one shot; `read` sees every statement. */
async function bigOrg(read: () => void = () => {}) {
  const db = testDb(() => read());
  const ada = await signInGithubUser(db, {
    githubId: 1,
    login: "ada",
    name: null,
    avatarUrl: null,
  });
  const org = await createOrg(db, ada.id, "Big");
  const seeded = await Promise.all(
    Object.entries(PROJECTS).map(async ([name, count]) => {
      const project = await createProject(db, ada.id, org.id, name);
      const ids = Array.from({ length: count }, (_, i) => `${name}-${String(i).padStart(3, "0")}`);
      await Promise.all(
        ids.map(async (id, i) => {
          await db.insert(builds).values({
            id,
            projectId: project.id,
            commitSha: "abc",
            branch: "main",
            status: "passed",
            createdAt: new Date(NOW.getTime() + i * 1000),
          });
          await db.insert(snapshots).values({
            id: `${id}-shot`,
            buildId: id,
            name: "home",
            ...VARIANT,
            envFingerprint: "fp",
            imageKey: "k",
            diffStatus: "new",
            reviewState: "accepted",
            reviewedBy: ada.id,
            reviewedAt: NOW,
          });
        }),
      );
      return { project, ids };
    }),
  );
  return { db, ada, org, seeded };
}

describe("an org larger than one read group", () => {
  test("parses to every project, build and shot, in order", async () => {
    const { db, ada, org, seeded } = await bigOrg();
    const res = exportResponse(await exportOrg(db, ada.id, org.id, NOW));
    expect(await res.json()).toEqual({
      version: 1,
      exportedAt: NOW.toISOString(),
      org: { id: org.id, name: "Big" },
      projects: seeded.map(({ project, ids }) => ({
        id: project.id,
        name: project.name,
        githubRepo: null,
        defaultBranch: project.defaultBranch,
        createdAt: project.createdAt.toISOString(),
        config: { routes: [] },
        flakes: [],
        builds: ids.map((id, i) => ({
          id,
          branch: "main",
          commitSha: "abc",
          status: "passed",
          createdAt: new Date(NOW.getTime() + i * 1000).toISOString(),
          finishedAt: null,
          decidedAt: null,
          shots: [
            {
              id: `${id}-shot`,
              name: "home",
              ...VARIANT,
              diffStatus: "new",
              baselineSnapshotId: null,
              reviewState: "accepted",
              reviewedAt: NOW.toISOString(),
              reviewer: { id: ada.id, login: "ada", name: null },
            },
          ],
        })),
      })),
    });
    expect(reportError).not.toHaveBeenCalled();
  });

  test("a build deleted after the export started is left out, and the file still parses", async () => {
    const { db, ada, org } = await bigOrg();
    const started = await exportOrg(db, ada.id, org.id, NOW);
    await db.delete(snapshots);
    await db.delete(builds);
    expect(await exportResponse(started).json()).toMatchObject({
      projects: Object.keys(PROJECTS).map((name) => ({ name, builds: [] })),
    });
  });

  test("a read that fails midway is reported and errors the stream", async () => {
    let failing = false;
    const { db, ada, org } = await bigOrg(() => {
      assert(!failing, "the database went away");
    });
    const started = await exportOrg(db, ada.id, org.id, NOW);
    const first = await started.parts.next();
    expect(first.value).toContain('"id":"a-000"');
    failing = true;
    const res = exportResponse(started);
    expect(res.status).toBe(200);
    await expect(res.text()).rejects.toThrow(/Failed query|went away/);
    expect(reportError).toHaveBeenCalledExactlyOnceWith(expect.any(Error), { area: "org-export" });
  });
});

async function* failsSecond() {
  yield "{";
  await Promise.resolve();
  throw new Error("the database went away");
}

test("a failure midway is reported in the request's own context, whoever reads the stream", async () => {
  const context = new AsyncLocalStorage<string>();
  const seen: (string | undefined)[] = [];
  vi.mocked(reportError).mockImplementationOnce(() => void seen.push(context.getStore()));
  // Bun calls `pull` in the context that made the stream; Node calls it in the reader's, as here.
  class ReaderContextStream extends ReadableStream<Uint8Array> {
    constructor({ pull, ...source }: UnderlyingDefaultSource<Uint8Array>) {
      super({ ...source, pull: (controller) => context.run("reader", () => pull?.(controller)) });
    }
  }
  vi.stubGlobal("ReadableStream", ReaderContextStream);
  onTestFinished(() => void vi.unstubAllGlobals());
  const res = context.run("request", () =>
    exportResponse({ org: { id: "o", name: "Big" }, parts: failsSecond() }),
  );
  await expect(res.text()).rejects.toThrow("went away");
  expect(seen).toEqual(["request"]);
});

test("a download cancelled during a read is not reported as a failure", async () => {
  const reading = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  async function* slow() {
    reading.resolve();
    await gate.promise;
    yield "{}";
  }
  const { body } = exportResponse({ org: { id: "o", name: "Big" }, parts: slow() });
  assert(body);
  await reading.promise;
  const cancelled = body.cancel();
  gate.resolve();
  await cancelled;
  expect(reportError).not.toHaveBeenCalled();
});

const sizes = (shots: number[]) =>
  groupBuilds(shots.map((n) => ({ shots: n }))).map((group) => group.map((b) => b.shots));

describe("groupBuilds", () => {
  test("a group ends at 100 builds", () => {
    expect(sizes(Array.from({ length: 201 }, () => 1)).map((g) => g.length)).toEqual([100, 100, 1]);
  });

  test("a group ends before 10,000 shots are passed; a bigger build is a group of its own", () => {
    expect(sizes([6000, 4000, 1, 12_000, 5])).toEqual([[6000, 4000], [1], [12_000], [5]]);
    expect(sizes([])).toEqual([]);
  });
});
