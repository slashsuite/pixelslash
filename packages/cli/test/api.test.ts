import { describe, expect, test } from "vitest";
import { apiClient, RemoteError, type FetchLike } from "../src/api.ts";

const SERVER = "https://ps.example";
const noWait = { sleep: async () => {} };

const answering =
  (status: number, body: string, headers: Record<string, string> = {}): FetchLike =>
  async () =>
    new Response(body, { status, headers });

async function refused(fetch: FetchLike): Promise<string> {
  const err = await apiClient(SERVER, "psu_secret", fetch, noWait)
    .get("/api/v1/projects")
    .then(
      () => undefined,
      (e: unknown) => e,
    );
  if (!(err instanceof RemoteError)) throw new Error(`expected a RemoteError, got ${String(err)}`);
  return err.message;
}

describe("a refused request", () => {
  test("a non-API answer names the status, the cf-ray and the start of the body", async () => {
    const page = `<!DOCTYPE html><title>520: Web server is returning an unknown error</title>${"x".repeat(400)}`;
    const msg = await refused(answering(520, page, { "cf-ray": "a5c12f8309c3cd06-AMS" }));
    const head = page.slice(0, 200);
    expect(msg).toBe(
      `GET /api/v1/projects -> 520 not the API's answer (cf-ray a5c12f8309c3cd06-AMS; body ${JSON.stringify(head)}) (after 6 tries)`,
    );
    expect(msg).not.toContain("psu_secret");
  });

  test("with no cf-ray and no body it says so", async () => {
    expect(await refused(answering(502, ""))).toBe(
      "GET /api/v1/projects -> 502 not the API's answer (no cf-ray; empty body) (after 6 tries)",
    );
  });

  test("the body is cut at 200 bytes, not 200 characters", async () => {
    const msg = await refused(answering(520, "é".repeat(150)));
    expect(msg).toContain(`body ${JSON.stringify("é".repeat(100))}`);
  });

  test("the API's own error is shown as it was, with no edge detail", async () => {
    const body = JSON.stringify({ error: { code: "unauthorized", message: "bad token" } });
    expect(await refused(answering(401, body, { "cf-ray": "r1" }))).toBe(
      `GET /api/v1/projects -> 401 unauthorized: bad token; run \`pixelslash login --server ${SERVER}\``,
    );
  });
});

describe("a request with no answer", () => {
  test("a socket the server closes names the call, the time and the error's code", async () => {
    // A real server that reads the request and hangs up without a byte back, as at 21:03Z in
    // hackcove CI. Before this the line said only `cannot reach <server>: <message>`.
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket) {
          socket.end();
        },
      },
    });
    try {
      const url = `http://127.0.0.1:${server.port}`;
      const before = Date.now();
      const err = await apiClient(url, "psu_secret", fetch, noWait)
        .get("/api/v1/projects")
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      if (!(err instanceof RemoteError))
        throw new Error(`expected a RemoteError, got ${String(err)}`);
      const match =
        /^GET \/api\/v1\/projects: cannot reach (\S+) at (\S+) \(ECONNRESET: .+\)$/.exec(
          err.message,
        );
      expect(match?.[1]).toBe(url);
      const at = Date.parse(match?.[2] ?? "");
      expect(at).toBeGreaterThanOrEqual(before);
      expect(at).toBeLessThanOrEqual(Date.now());
    } finally {
      server.stop(true);
    }
  });
});

/** A fetch that gives each answer in turn (an Error is thrown), and how many calls it took. */
function inTurn(...answers: (() => Response | Error)[]): FetchLike & { calls: number } {
  const fetch = Object.assign(
    async (): ReturnType<FetchLike> => {
      const next = answers[Math.min(fetch.calls++, answers.length - 1)]?.();
      if (next instanceof Error) throw next;
      if (!next) throw new Error("no answer");
      return next;
    },
    { calls: 0 },
  );
  return fetch;
}

const edgePage = (status: number): Response =>
  new Response("<!DOCTYPE html><title>502: Bad gateway</title>", {
    status,
    headers: { "cf-ray": "a649ad9f6ec85121-LAX" },
  });
const ok = () => Response.json({ projects: [] });

describe("a GET retries what the edge or the network dropped", () => {
  test("a Cloudflare 502 page, then the answer: the call succeeds", async () => {
    const fetch = inTurn(
      () => edgePage(502),
      () => ok(),
    );
    const waits: number[] = [];
    const reply = await apiClient(SERVER, "t", fetch, {
      sleep: async (ms) => void waits.push(ms),
    }).get("/api/v1/projects");
    expect(reply.body).toEqual({ projects: [] });
    expect(fetch.calls).toBe(2);
    expect(waits).toEqual([1000]);
  });

  test.each([503, 504, 520, 524, 429])("a %i, then the answer", async (status) => {
    const fetch = inTurn(
      () => edgePage(status),
      () => ok(),
    );
    await apiClient(SERVER, "t", fetch, noWait).get("/api/v1/projects");
    expect(fetch.calls).toBe(2);
  });

  test("a reset socket, then the answer", async () => {
    const fetch = inTurn(
      () => new Error("socket closed"),
      () => ok(),
    );
    await apiClient(SERVER, "t", fetch, noWait).get("/api/v1/projects");
    expect(fetch.calls).toBe(2);
  });

  test("a body cut off mid-read, then the answer", async () => {
    const fetch = inTurn(
      () => new Response(new ReadableStream({ start: (c) => c.error(new Error("socket closed")) })),
      () => ok(),
    );
    await apiClient(SERVER, "t", fetch, noWait).get("/api/v1/projects");
    expect(fetch.calls).toBe(2);
  });

  test("six edge pages in a row: the last one's cf-ray and body show", async () => {
    const fetch = inTurn(() => edgePage(502));
    const err = await apiClient(SERVER, "t", fetch, noWait)
      .get("/api/v1/projects")
      .catch((e: unknown) => e);
    expect(fetch.calls).toBe(6);
    if (!(err instanceof RemoteError))
      throw new Error(`expected a RemoteError, got ${String(err)}`);
    expect(err.message).toBe(
      'GET /api/v1/projects -> 502 not the API\'s answer (cf-ray a649ad9f6ec85121-LAX; body "<!DOCTYPE html><title>502: Bad gateway</title>") (after 6 tries)',
    );
  });

  test.each([401, 404])("a %i is the API's answer and is not retried", async (status) => {
    const fetch = inTurn(
      () => Response.json({ error: { code: "x", message: "no" } }, { status }),
      () => ok(),
    );
    await expect(apiClient(SERVER, "t", fetch, noWait).get("/api/v1/projects")).rejects.toThrow(
      RemoteError,
    );
    expect(fetch.calls).toBe(1);
  });

  test("the API's own 500 is not retried", async () => {
    const fetch = inTurn(
      () => Response.json({ error: "boom" }, { status: 500 }),
      () => ok(),
    );
    await expect(apiClient(SERVER, "t", fetch, noWait).get("/api/v1/projects")).rejects.toThrow(
      "500 boom",
    );
    expect(fetch.calls).toBe(1);
  });

  test("a POST is a write and is never retried", async () => {
    const fetch = inTurn(
      () => edgePage(502),
      () => ok(),
    );
    await expect(apiClient(SERVER, "t", fetch, noWait).post("/api/v1/x", {})).rejects.toThrow(
      "502",
    );
    const reset = inTurn(
      () => new Error("socket closed"),
      () => ok(),
    );
    await expect(apiClient(SERVER, "t", reset, noWait).post("/api/v1/x")).rejects.toThrow(
      "cannot reach",
    );
    expect(fetch.calls + reset.calls).toBe(2);
  });
});

const limited = (retryAfter?: string) => () =>
  Response.json(
    { error: { code: "rate_limited", message: "slow down" } },
    { status: 429, ...(retryAfter !== undefined && { headers: { "retry-after": retryAfter } }) },
  );

/** One GET against `answers`: each wait it took, its calls and the error it ended in, if any. */
async function waitsOf(...answers: (() => Response)[]) {
  const fetch = inTurn(...answers);
  const waits: number[] = [];
  const error = await apiClient(SERVER, "t", fetch, {
    sleep: async (ms) => void waits.push(ms),
  })
    .get("/api/v1/projects")
    .then(
      () => null,
      (e: unknown) => (e instanceof RemoteError ? e.message : String(e)),
    );
  return { waits, calls: fetch.calls, error };
}
const refusedAfter = (tries: number) =>
  `GET /api/v1/projects -> 429 rate_limited: slow down (after ${tries} tries)`;
const busy = () => new Response("", { status: 503, headers: { "retry-after": "20" } });

describe("a GET waits as long as a 429's retry-after asks", () => {
  test("whole seconds replace that try's wait, and the next failure keeps its place in the schedule", async () => {
    expect(await waitsOf(limited("20"), () => edgePage(502), ok)).toEqual({
      waits: [20_000, 2000],
      calls: 3,
      error: null,
    });
  });

  test("one wait is at most 60 s, and a second 429 is then thrown", async () => {
    expect(await waitsOf(limited("3600"), ok)).toEqual({ waits: [60_000], calls: 2, error: null });
    expect(await waitsOf(limited("3600"))).toEqual({
      waits: [60_000],
      calls: 2,
      error: refusedAfter(2),
    });
  });

  test("the waits of one GET add up to at most 60 s, then the 429 is thrown", async () => {
    expect(await waitsOf(limited("25"))).toEqual({
      waits: [25_000, 25_000, 10_000],
      calls: 4,
      error: refusedAfter(4),
    });
  });

  test("short waits still end at six tries", async () => {
    expect(await waitsOf(limited("1"))).toEqual({
      waits: [1000, 1000, 1000, 1000, 1000],
      calls: 6,
      error: refusedAfter(6),
    });
  });

  test.each([undefined, "", "soon", "1.5", "-5", "Wed, 21 Oct 2026 07:28:00 GMT"])(
    "a retry-after of %j keeps the schedule",
    async (header) => {
      expect(await waitsOf(limited(header))).toEqual({
        waits: [1000, 2000, 4000, 8000, 15_000],
        calls: 6,
        error: refusedAfter(6),
      });
    },
  );

  test("a 503's retry-after is not read", async () => {
    expect((await waitsOf(busy, ok)).waits).toEqual([1000]);
  });
});
