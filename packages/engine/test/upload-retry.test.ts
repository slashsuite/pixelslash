import { afterAll, describe, expect, test } from "vitest";
import { FINALISE_BUDGET_MS, FINALIZE_TIMEOUT_MS } from "../src/finalize-timing.ts";
import { uploadSnapshots } from "../src/upload.ts";
import { fakeServer } from "./fake-server.ts";
import { cleanup, entry, gitOpts, repo, snapshotDir } from "./upload-fixtures.ts";

afterAll(cleanup);

// What `vite preview` answers when its proxy to workerd hits a reset socket (ob 1630).
const PROXY_500 = () =>
  new Response(
    '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Error</title>\n</head>\n<body>\n<pre>TypeError: fetch failed<br> &nbsp; &nbsp;at Object.processResponse (undici/index.js:237:16)</pre>\n</body>\n</html>\n',
    { status: 500, headers: { "content-type": "text/html" } },
  );

async function upload(
  fetch: (url: string, init?: RequestInit) => Promise<Response>,
  onSleep: (ms: number) => void = () => {},
  clock: { now?: () => number; finalizeTimeoutMs?: number } = {},
) {
  const { dir: cwd } = await repo(1, 1);
  const dir = await snapshotDir([entry("home")]);
  const warnings: string[] = [];
  const waits: number[] = [];
  const run = uploadSnapshots(
    { dir, server: "https://ps.example", token: "t", git: gitOpts(cwd) },
    {
      fetch,
      warn: (m) => warnings.push(m),
      sleep: async (ms) => {
        waits.push(ms);
        onSleep(ms);
      },
      ...clock,
    },
  );
  return { run, warnings, waits };
}

describe("uploadSnapshots retries what the API never answered", () => {
  test("a 500 from a proxy in front of the API is tried again, and the upload completes", async () => {
    let refused = 0;
    const server = fakeServer((c) =>
      c.url.endsWith("/builds") && refused++ === 0 ? PROXY_500() : undefined,
    );
    const { run, warnings, waits } = await upload(server.fetch);
    await expect(run).resolves.toMatchObject({ buildId: "b1", snapshots: 1 });
    expect(warnings).toEqual([
      "upload: open build: POST /api/v1/builds -> 500 TypeError: fetch failed; trying again (2/6)",
    ]);
    expect(waits).toEqual([1000]);
    expect(server.calls.map((c) => c.method)).toEqual(["POST", "POST", "POST", "PUT", "POST"]);
  });

  test("a finalise the API never answered stops after 6 tries, naming the step and the answer", async () => {
    const server = fakeServer((c) => (c.url.endsWith("/finalize") ? PROXY_500() : undefined));
    const { run, warnings, waits } = await upload(server.fetch);
    await expect(run).rejects.toThrow(
      "upload failed: finalize: POST /api/v1/builds/b1/finalize -> 500 TypeError: fetch failed (after 6 tries)",
    );
    expect(waits).toEqual([1000, 2000, 4000, 8000, 15000]);
    expect(warnings).toHaveLength(5);
    expect(server.calls.filter((c) => c.url.endsWith("/finalize"))).toHaveLength(6);
  });

  // A deploy stops pixelslash-web for about 13 s (PS-224); the clock below is the fake sleeps'.
  test("a server that refuses connections for 13 s is waited out, and the upload completes", async () => {
    const server = fakeServer();
    let clock = 0;
    const { run } = await upload(
      async (url, init) => {
        if (clock < 13_000) throw new Error("connect ECONNREFUSED example.test:3000");
        return server.fetch(url, init);
      },
      (ms) => (clock += ms),
    );
    await expect(run).resolves.toMatchObject({ buildId: "b1", snapshots: 1 });
  });

  test("a server that stays refused past the window still fails loudly, naming the step", async () => {
    const { run, waits } = await upload(async () => {
      throw new Error("connect ECONNREFUSED example.test:3000");
    });
    await expect(run).rejects.toThrow(
      /^upload failed: open build: POST https:\/\/ps\.example\/api\/v1\/builds: connect ECONNREFUSED .* \(after 6 tries\)$/,
    );
    expect(waits.reduce((a, b) => a + b, 0)).toBe(30_000);
  });

  test("a connection that fails is tried again", async () => {
    const server = fakeServer();
    let thrown = 0;
    const { run, warnings } = await upload(async (url, init) => {
      if (thrown++ === 0) throw new Error("The socket connection was closed unexpectedly");
      return server.fetch(url, init);
    });
    await expect(run).resolves.toMatchObject({ buildId: "b1" });
    expect(warnings[0]).toMatch(
      /^upload: open build: POST https:\/\/ps\.example\/api\/v1\/builds: The socket/,
    );
  });

  test("an error the API answered is not tried again", async () => {
    const server = fakeServer((c) =>
      c.method === "PUT" ? Response.json({ error: "R2 put failed" }, { status: 500 }) : undefined,
    );
    const { run, warnings } = await upload(server.fetch);
    await expect(run).rejects.toThrow(
      "upload failed: upload home / chromium / 1280x720 / light: PUT /api/v1/builds/b1/snapshots -> 500 R2 put failed",
    );
    expect(warnings).toEqual([]);
    expect(server.calls.filter((c) => c.method === "PUT")).toHaveLength(1);
  });

  test("a build the plan refuses fails at once, in the server's words, with its status and code", async () => {
    const error = "this organisation's plan allows 3 builds a day (UTC)";
    const server = fakeServer((c) =>
      c.url.endsWith("/builds")
        ? Response.json({ error, code: "plan_limit" }, { status: 402 })
        : undefined,
    );
    const { run, warnings, waits } = await upload(server.fetch);
    await expect(run).rejects.toThrow(
      `upload failed: open build: POST /api/v1/builds -> 402 ${error}`,
    );
    await expect(run).rejects.toMatchObject({ status: 402, code: "plan_limit" });
    expect(warnings).toEqual([]);
    expect(waits).toEqual([]);
    expect(server.calls).toHaveLength(1);
  });
});

/** The server's bound on a run's claim (`STALE_PROCESSING_MS` in the web app, pinned there). */
const STALE_PROCESSING_MS = 5 * 60_000;

/**
 * A CI project's finalise on a fake clock, as the server answers it: the first finalise claims
 * the build and measures for `runMs`; a finalise while that run is going answers `processing`,
 * one after it ends the verdict, and one after the claim has gone stale errors the build as the
 * server's `heldElsewhere` does. The client's request timeout is real but short (5 ms); when it
 * fires, the fake clock moves on by the timeout the CLI ships with, as if the request had waited
 * that long.
 */
function measuringServer(runMs: number) {
  const server = fakeServer();
  let clock = 0;
  let claimedAt: number | undefined;
  const finalises: number[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    if (!url.endsWith("/finalize")) return server.fetch(url, init);
    finalises.push(clock);
    if (claimedAt === undefined) {
      claimedAt = clock;
      // The run outlasts the request: the client gives up first.
      return new Promise((_, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error("finalize sent with no timeout"));
          return;
        }
        signal.addEventListener("abort", () => {
          clock += FINALIZE_TIMEOUT_MS;
          reject(signal.reason);
        });
      });
    }
    // A stale claim is read first: on Workers the client's abort can cancel the run with its
    // request, so a finalise that comes after the bound finds a dead claim, not a verdict.
    if (clock - claimedAt >= STALE_PROCESSING_MS)
      return Response.json({
        id: "b1",
        status: "errored",
        error: "the run measuring this build died; re-run the CI job",
        unmeasured: 0,
      });
    if (clock - claimedAt >= runMs)
      return Response.json({ id: "b1", status: "passed", error: null, unmeasured: 0 });
    return Response.json({ id: "b1", status: "processing", error: null, unmeasured: 0 });
  };
  return {
    fetch,
    finalises,
    tick: (ms: number) => (clock += ms),
    clock: { now: () => clock, finalizeTimeoutMs: 5 },
  };
}

describe("a finalise slower than the CLI's request timeout", () => {
  test("is asked again while the run measures, and the build reaches its outcome, not errored", async () => {
    // Four minutes of measuring: longer than one request may wait, inside the server's bound.
    const server = measuringServer(4 * 60_000);
    const { run, warnings } = await upload(server.fetch, server.tick, server.clock);
    await expect(run).resolves.toMatchObject({ buildId: "b1", snapshots: 1 });
    expect(warnings[0]).toMatch(
      /^upload: finalize: POST .*: no answer within 0\.005 s; trying again/,
    );
    expect(warnings).toContain(
      "upload: build b1 is still being measured on the server; asking again in 15 s",
    );
    // The first ask after the timeout comes while the claim is fresh, and so do all the rest.
    expect(server.finalises[1]).toBeLessThan(STALE_PROCESSING_MS);
    expect(server.finalises.at(-1)).toBeLessThan(STALE_PROCESSING_MS);
  });

  // No finalise starts past the budget, so the upload ends within it plus one request's wait.
  test.each([
    ["from the first finalise", 0, /no answer within 0\.005 s/],
    ["after answering processing for 9 minutes", 9 * 60_000, /no answer within 0\.005 s/],
    // The last poll's wait reaches the budget: no finalise is sent after it.
    [
      "after answering processing for 10 minutes",
      10 * 60_000,
      /still being measured .* 10 minutes/,
    ],
  ])("a server that stops answering %s fails the upload in time", async (_, answersFor, fails) => {
    let clock = 0;
    const server = fakeServer();
    const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
      if (!url.endsWith("/finalize")) return server.fetch(url, init);
      if (clock < answersFor)
        return Response.json({ id: "b1", status: "processing", error: null, unmeasured: 0 });
      return new Promise((_settle, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error("finalize sent with no timeout"));
          return;
        }
        signal.addEventListener("abort", () => {
          clock += FINALIZE_TIMEOUT_MS;
          reject(signal.reason);
        });
      });
    };
    const { run } = await upload(fetch, (ms) => (clock += ms), {
      now: () => clock,
      finalizeTimeoutMs: 5,
    });
    await expect(run).rejects.toThrow(fails);
    expect(clock).toBeLessThanOrEqual(FINALISE_BUDGET_MS + FINALIZE_TIMEOUT_MS);
  });

  test("a server that answers processing for ever is given up on after the budget", async () => {
    let clock = 0;
    const server = fakeServer((c) =>
      c.url.endsWith("/finalize")
        ? Response.json({ id: "b1", status: "processing", error: null, unmeasured: 0 })
        : undefined,
    );
    const { run, waits } = await upload(server.fetch, (ms) => (clock += ms), { now: () => clock });
    await expect(run).rejects.toThrow(
      "upload failed: finalize: build b1 was still being measured on the server after 10 minutes",
    );
    expect(waits.slice(0, 5)).toEqual([2000, 5000, 10_000, 15_000, 15_000]);
    expect(clock).toBeGreaterThanOrEqual(FINALISE_BUDGET_MS);
    expect(clock).toBeLessThan(FINALISE_BUDGET_MS + 15_000);
  });
});
