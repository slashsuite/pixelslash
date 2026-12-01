import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { run } from "../src/run.ts";
import { capture, cleanup, tmp } from "./support.ts";
import { SERVER, USER_TOKEN, build, fakeApi } from "./remote-support.ts";
import { gitRepo, snapshotDir } from "./upload-support.ts";
import { at as valueAt } from "./json-support.ts";

afterAll(cleanup);

type Step = "processing" | "changes" | "passed" | "failed" | "errored";

const COUNTS: Record<Step, Record<string, number>> = {
  processing: { to_review: 0, accepted: 0, rejected: 0 },
  changes: { to_review: 1, accepted: 0, rejected: 0 },
  passed: { to_review: 0, accepted: 1, rejected: 0 },
  failed: { to_review: 0, accepted: 0, rejected: 1 },
  errored: { to_review: 0, accepted: 0, rejected: 0 },
};

const shot = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  viewport: "1280x720",
  theme: "light",
  group: "changed",
  review_state: "pending",
  skipped_flaky: false,
  ...extra,
});

/** A step, or an `errored` build with that error. */
type Read = Step | { error: string };

const ceiling = (left: number) => ({ error: `diff ceiling: ${left} left` });

/** The build read for `id`, as the server would answer it at `read`. */
const buildAt = (id: string, read: Read, snapshots = [shot("home")]) => {
  const at = read === "errored" ? { error: "diff ceiling" } : read;
  const step = typeof at === "string" ? at : "errored";
  const error = typeof at === "string" ? null : at.error;
  return {
    api_version: 1,
    build: {
      ...build(id),
      status: step,
      error,
      counts: { ...build(id).counts, ...COUNTS[step] },
      snapshots,
    },
  };
};

/**
 * `fakeApi`, with `/api/v1/builds/<id>` walking `steps` one read at a time and staying on the
 * last. A fake clock: `sleep` moves `now` on, so a timeout costs no real time.
 */
function walk(steps: Read[], id = "b2", snapshots?: ReturnType<typeof shot>[]) {
  const api = fakeApi();
  let reads = 0;
  let clock = 0;
  const sleeps: number[] = [];
  const fetch = (raw: string, init?: RequestInit) => {
    if (new URL(raw).pathname === `/api/v1/builds/${id}` && (init?.method ?? "GET") === "GET") {
      const step = steps[Math.min(reads, steps.length - 1)] ?? "processing";
      api.replies[`/api/v1/builds/${id}`] = buildAt(id, step, snapshots);
      reads += 1;
    }
    return api.fetch(raw, init);
  };
  return {
    api,
    sleeps,
    reads: () => reads,
    deps: async (cwd?: string) => ({
      env: { PIXELSLASH_TOKEN: USER_TOKEN },
      fetch,
      cwd: cwd ?? (await tmp()),
      now: () => clock,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock += ms;
      },
    }),
  };
}

const status = (...more: string[]) => ["status", "--server", SERVER, ...more];

const headOf = (cwd: string) =>
  Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd }).stdout.toString().trim();

describe("pixelslash status --wait", () => {
  test("processing → pending → accepted exits 0", async () => {
    const w = walk(["processing", "changes", "passed"]);
    const cap = capture();
    const code = await run(status("--build", "b2", "--wait"), cap.io, await w.deps());
    expect(code).toBe(0);
    expect(w.reads()).toBe(3);
    expect(w.sleeps).toEqual([15_000, 15_000]);
    expect(cap.stdout).toContain(`build b2  ${SERVER}/projects/p1/builds/b2`);
    expect(cap.stdout).toContain("passed: 0 waiting · 1 accepted · 0 rejected");
    expect(cap.stderr).toContain("waiting on build b2: processing");
    expect(cap.stderr).toContain("waiting on build b2: changes: 1 waiting");
  });

  test("processing → pending → rejected exits 4", async () => {
    const w = walk(["processing", "changes", "failed"]);
    const cap = capture();
    expect(await run(status("--build", "b2", "--wait"), cap.io, await w.deps())).toBe(4);
    expect(cap.stdout).toContain("failed: 0 waiting · 0 accepted · 1 rejected");
  });

  test("still pending at --timeout exits 5", async () => {
    const w = walk(["processing", "changes"]);
    const cap = capture();
    const argv = status("--build", "b2", "--wait", "--timeout", "1m", "--interval", "25s");
    expect(await run(argv, cap.io, await w.deps())).toBe(5);
    // 25 + 25 + the 10 s left, then one last read at the deadline.
    expect(w.sleeps).toEqual([25_000, 25_000, 10_000]);
    expect(w.reads()).toBe(4);
    expect(cap.stderr).toContain("still waiting after 60s");
  });

  test("an errored build exits 3 with its error, once the next read finds the same error", async () => {
    // A different error on the next read is another run of the diff, so it reads on.
    const w = walk(["processing", ceiling(61), ceiling(30)]);
    const cap = capture();
    expect(await run(status("--build", "b2", "--wait"), cap.io, await w.deps())).toBe(3);
    expect(cap.stdout).toContain("errored (diff ceiling: 30 left)");
    expect(w.reads()).toBe(4);
  });

  test("a build errored for a moment between two of the renderer's runs is waited on, not the end", async () => {
    // The diff stopped at its ceiling; the renderer's next finalise had the build processing again.
    const w = walk(["processing", "errored", "processing", "passed"]);
    const cap = capture();
    expect(await run(status("--build", "b2", "--wait"), cap.io, await w.deps())).toBe(0);
    expect(cap.stdout).toContain("passed: 0 waiting · 1 accepted · 0 rejected");
    expect(w.sleeps).toEqual([15_000, 15_000, 15_000]);
  });

  test("a flaky shot skipped by policy does not wait, and is listed on its own line", async () => {
    const shots = [shot("home"), shot("clock", { skipped_flaky: true })];
    const w = walk(["passed"], "b2", shots);
    const cap = capture();
    expect(await run(status("--build", "b2", "--wait"), cap.io, await w.deps())).toBe(0);
    expect(cap.stdout).toMatch(/^skipped flaky: clock \(1280x720 light\)$/m);
    expect(cap.stdout).not.toContain("skipped flaky: home");
  });
});

describe("pixelslash status without --wait", () => {
  test("reads once: pending exits 5, --json prints the reply as sent", async () => {
    const w = walk(["changes"]);
    const cap = capture();
    expect(await run(status("--build", "b2", "--json"), cap.io, await w.deps())).toBe(5);
    expect(w.reads()).toBe(1);
    expect(cap.stdout).toBe(`${JSON.stringify(buildAt("b2", "changes"))}\n`);
  });

  test("--branch picks the branch's newest build", async () => {
    const w = walk(["passed"]);
    const cap = capture();
    expect(await run(status("--branch", "feature"), cap.io, await w.deps())).toBe(0);
    const paths = w.api.seen.map((s) => `${s.url.pathname}${s.url.search}`);
    expect(paths).toContain("/api/v1/projects/p1/builds?branch=feature&limit=100");
    expect(paths.at(-1)).toBe("/api/v1/builds/b2");
  });

  test("--commit matches a build by its SHA's prefix", async () => {
    const w = walk(["passed"], "b1");
    w.api.replies["/api/v1/projects/p1/builds"] = {
      api_version: 1,
      builds: [build("b2"), { ...build("b1"), commit_sha: "abc1234ffff" }],
      next_cursor: null,
    };
    const cap = capture();
    expect(await run(status("--commit", "abc1234"), cap.io, await w.deps())).toBe(0);
    expect(cap.stdout).toContain("build b1");
  });

  test("by default reads the build `upload` recorded in the snapshot dir at this commit", async () => {
    const cwd = await gitRepo();
    const record = { server: SERVER, build: "b9", commit: headOf(cwd) };
    await Bun.write(join(cwd, "pixelslash-snapshots", "build.json"), JSON.stringify(record));
    const w = walk(["passed"], "b9");
    expect(await run(status(), capture().io, await w.deps(cwd))).toBe(0);
    expect(w.reads()).toBe(1);
  });

  test("a build recorded at another commit is stale: the current commit's build is read", async () => {
    const cwd = await gitRepo();
    const record = { server: SERVER, build: "b9", commit: "0000000" };
    await Bun.write(join(cwd, "pixelslash-snapshots", "build.json"), JSON.stringify(record));
    const w = walk(["passed"], "b1");
    w.api.replies["/api/v1/projects/p1/builds"] = {
      api_version: 1,
      builds: [{ ...build("b1"), commit_sha: headOf(cwd) }],
      next_cursor: null,
    };
    const cap = capture();
    expect(await run(status(), cap.io, await w.deps(cwd))).toBe(0);
    expect(cap.stdout).toContain("build b1");
  });

  test("with nothing recorded, the current commit's newest build", async () => {
    const cwd = await gitRepo();
    const head = headOf(cwd);
    const w = walk(["passed"], "b1");
    w.api.replies["/api/v1/projects/p1/builds"] = {
      api_version: 1,
      builds: [build("b2"), { ...build("b1"), commit_sha: head }],
      next_cursor: null,
    };
    const cap = capture();
    expect(await run(status(), cap.io, await w.deps(cwd))).toBe(0);
    expect(cap.stdout).toContain("build b1");
  });

  test("no build at the commit exits 3", async () => {
    const w = walk(["passed"]);
    const cap = capture();
    expect(await run(status("--commit", "deadbee"), cap.io, await w.deps())).toBe(3);
    expect(cap.stderr).toContain("no build in web at commit deadbee");
  });

  test.each([
    [["--build", "b2", "--branch", "x"]],
    [["--build", "b2", "--timeout", "1m"]],
    [["--build", "b2", "--wait", "--interval", "soon"]],
    [["--build", "b2", "--wait", "--timeout", "0s"]],
  ])("%j is a usage error", async (more) => {
    const w = walk(["passed"]);
    expect(await run(status(...more), capture().io, await w.deps())).toBe(2);
  });
});

describe("pixelslash upload --wait", () => {
  test("records the build in DIR, then waits for it and exits by its outcome", async () => {
    const [cwd, dir] = [await gitRepo(), await snapshotDir()];
    const w = walk(["changes", "failed"], "build-9");
    const cap = capture();
    const code = await run(
      ["upload", dir, "--server", SERVER, "--wait", "--interval", "5s"],
      cap.io,
      await w.deps(cwd),
    );
    expect(code).toBe(4);
    expect(cap.stdout).toContain("build: build-9");
    expect(cap.stdout).toContain("failed: 0 waiting · 0 accepted · 1 rejected");
    expect(await Bun.file(join(dir, "build.json")).json()).toEqual({
      server: SERVER,
      build: "build-9",
      commit: headOf(cwd),
    });
  });

  test("without --wait it exits 0 and does not read the build", async () => {
    const [cwd, dir] = [await gitRepo(), await snapshotDir()];
    const w = walk(["changes"], "build-9");
    expect(await run(["upload", dir, "--server", SERVER], capture().io, await w.deps(cwd))).toBe(0);
    expect(w.reads()).toBe(0);
  });
});

const CAUSE = {
  snapshot_id: "w0",
  build_id: "b1",
  project_id: "p1",
  project_name: "web",
  accepted_by: "ada",
  accepted_at: "2026-11-02T10:00:00.000Z",
};

const twinOf = (stale: boolean) => ({
  snapshot_id: "a1",
  platform: "android",
  device: "pixel-8",
  viewport: "1080x2400",
  has_metrics: false,
  stale,
  stale_cause: stale ? CAUSE : null,
});

/** Build `b2` as the server reads it, with one linked web shot whose android twin is (not) stale. */
const withTwins = (stale: boolean) => {
  const api = fakeApi();
  const at = buildAt("b2", "changes");
  api.replies["/api/v1/builds/b2"] = {
    ...at,
    build: {
      ...at.build,
      twins: {
        twin_project: null,
        linked: [
          {
            snapshot_id: "w1",
            name: "Button/md-primary",
            theme: "dark",
            platform: "web",
            stale: false,
            stale_cause: null,
            twins: [twinOf(stale)],
            missing: [],
          },
        ],
        unlinked: [],
      },
    },
  };
  return api;
};

const read = async (api: ReturnType<typeof fakeApi>, ...more: string[]) => {
  const cap = capture();
  const code = await run(status("--build", "b2", ...more), cap.io, {
    env: { PIXELSLASH_TOKEN: USER_TOKEN },
    fetch: api.fetch,
    cwd: await tmp(),
  });
  return { code, out: cap.stdout };
};

describe("pixelslash status: stale twins (PS-297)", () => {
  test("a stale twin is a sentence under the summary, and does not change the exit code", async () => {
    const r = await read(withTwins(true));
    expect(r.code).toBe(5);
    expect(r.out).toContain(
      `Button/md-primary dark on android is stale: web changed in build ${SERVER}/projects/p1/builds/b1, accepted by ada 2026-11-02\n`,
    );
  });

  test("a fresh twin prints nothing extra, and --json is the reply as sent", async () => {
    expect((await read(withTwins(false))).out).not.toContain("stale");
    const json: unknown = JSON.parse((await read(withTwins(true), "--json")).out);
    expect(valueAt(json, "build", "twins", "linked", 0, "twins", 0)).toMatchObject({
      stale: true,
      stale_cause: CAUSE,
    });
  });
});
