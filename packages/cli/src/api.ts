import { USER_AGENT } from "@slashsuite/pixelslash-engine";

/**
 * The exit code for a remote command the server did not answer with what was asked: the token was
 * refused, the server could not be reached, the id is not there, or the server failed. Exit 1 stays
 * the new-violations code (invariant 3) and 2 the usage code.
 */
export const REMOTE_EXIT = 3;

/** Why a request to the server got no usable answer. The message never carries the token. */
export class RemoteError extends Error {}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** A reply as sent (`text`, for `--json`) and parsed (`body`, for the table). */
export type Reply = { text: string; body: Record<string, unknown> };

/** The one way the CLI (and later the MCP server) talks to `/api/v1`: as one token, to one server. */
export type ApiClient = {
  server: string;
  get(path: string, query?: Record<string, string | undefined>): Promise<Reply>;
  /** One of the API's few writes (resolving a flaky shot, a review decision), with a JSON body when it takes one. */
  post(path: string, body?: unknown): Promise<Reply>;
};

/** A signed blob URL (an image, a metrics file), fetched only when it is on the configured server. */
export async function fetchBlob(
  server: string,
  fetch: FetchLike,
  url: string,
): Promise<ArrayBuffer> {
  if (new URL(url).origin !== new URL(server).origin)
    throw new RemoteError(`${url} is not on ${server}; not fetched`);
  const res = await fetch(url).catch((e: unknown) => {
    throw new RemoteError(`cannot fetch ${url}: ${e instanceof Error ? e.message : String(e)}`);
  });
  if (!res.ok) throw new RemoteError(`GET ${url} -> ${res.status}`);
  return res.arrayBuffer();
}

/**
 * An attempt that may succeed if tried again; `error` is what to show if none does, and `afterMs` the
 * wait a 429 asked for.
 */
class Retry {
  constructor(
    readonly error: RemoteError,
    readonly afterMs?: number,
  ) {}
}

export function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export const str = (v: unknown): string => (typeof v === "string" ? v : "");

export const objects = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter(isObj) : [];

/** The API's own error: `{error: {code, message}}` on a read endpoint, `{error: "…"}` on an upload one. */
function apiError(text: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isObj(parsed)) return undefined;
    const { error } = parsed;
    if (typeof error === "string") return error;
    if (isObj(error)) return [str(error.code), str(error.message)].filter(Boolean).join(": ");
  } catch {
    // Not JSON: not an answer the API gave.
  }
  return undefined;
}

/**
 * What came back when the answer is not the API's own, such as a Cloudflare 520 page: the `cf-ray`
 * that names the request at the edge, and the start of the body. A `GET` retries such an answer
 * (`transient`); the message is the last attempt's, so the cause still shows when all of them fail.
 */
function notApiAnswer(res: Response, text: string): string {
  const ray = res.headers.get("cf-ray");
  const head = new TextDecoder().decode(new TextEncoder().encode(text).slice(0, 200));
  const body = head ? `body ${JSON.stringify(head)}` : "empty body";
  return `not the API's answer (${ray ? `cf-ray ${ray}` : "no cf-ray"}; ${body})`;
}

function refusal(server: string, call: string, res: Response, text: string): RemoteError {
  const detail = apiError(text) ?? notApiAnswer(res, text);
  const hint = res.status === 401 ? `; run \`pixelslash login --server ${server}\`` : "";
  return new RemoteError(`${call} -> ${res.status} ${detail}${hint}`);
}

/**
 * A request that got no answer at all, such as a socket the far end closed: which call it was, when
 * (to match the server's or the edge's logs, since CI output can be buffered), and the error's code
 * (`ECONNRESET`, `ConnectionRefused`) when it has one. A `GET` retries it; a `POST` does not.
 */
function unreachable(server: string, call: string, e: unknown): RemoteError {
  const message = e instanceof Error ? e.message : String(e);
  const code = isObj(e) && typeof e.code === "string" ? `${e.code}: ` : "";
  return new RemoteError(
    `${call}: cannot reach ${server} at ${new Date().toISOString()} (${code}${message})`,
  );
}

/**
 * The wait before each retry of a `GET`, as the engine's upload client: bounded, about 30 s in all,
 * which outlasts a brief edge or deploy hiccup. A `POST` is a write and is never retried.
 */
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];

/**
 * The most one `GET` waits in all because a 429's `retry-after` asked it to. Those waits replace the
 * ones above, try for try; a 429 that asks again once this is spent is the answer.
 */
const RETRY_AFTER_MAX_MS = 60_000;

/** The wait a 429 asks for in `retry-after`, in whole seconds; undefined for any other answer or form. */
function retryAfterMs(res: Response): number | undefined {
  const seconds = res.status === 429 ? res.headers.get("retry-after") : null;
  return seconds !== null && /^\d+$/.test(seconds) ? Number(seconds) * 1000 : undefined;
}

/** The wait after failed try `n` (from 0) of a `GET`; undefined when that failure is its answer. */
function nextWait({ afterMs }: Retry, n: number, asked: number): number | undefined {
  if (n >= RETRY_DELAYS_MS.length || afterMs === undefined) return RETRY_DELAYS_MS[n];
  return asked < RETRY_AFTER_MAX_MS ? Math.min(afterMs, RETRY_AFTER_MAX_MS - asked) : undefined;
}

/**
 * An answer worth another try: the edge's gateway and overload codes, and a 5xx that is not the API's
 * own JSON error (Cloudflare's 52x pages). The API's own 500 and every other 4xx are its answer.
 */
function transient(status: number, text: string): boolean {
  return [429, 502, 503, 504].includes(status) || (status >= 500 && !apiError(text));
}

export type ApiClientOptions = { sleep?: ((ms: number) => Promise<void>) | undefined };

function parseReply(call: string, text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RemoteError(`${call}: the server did not answer with JSON`);
  }
  if (!isObj(parsed)) throw new RemoteError(`${call}: the server's answer is not an object`);
  return parsed;
}

export function apiClient(
  server: string,
  token: string,
  fetch: FetchLike,
  options: ApiClientOptions = {},
): ApiClient {
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  type Call = { method: string; path: string; qs: string; body: unknown };
  // Each failed attempt of a GET waits (`nextWait`) and goes again; the last throws. `asked` is how
  // long this GET has waited so far because a 429 asked it to.
  const request = async (call: Call, n = 0, asked = 0): Promise<Reply> => {
    try {
      return await once(call);
    } catch (e) {
      if (!(e instanceof Retry)) throw e;
      const wait = call.method === "GET" ? nextWait(e, n, asked) : undefined;
      if (wait === undefined)
        throw n > 0 ? new RemoteError(`${e.error.message} (after ${n + 1} tries)`) : e.error;
      await sleep(wait);
      return request(call, n + 1, e.afterMs === undefined ? asked : asked + wait);
    }
  };
  const once = async ({ method, path, qs, body }: Call): Promise<Reply> => {
    const call = `${method} ${path}`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      "user-agent": USER_AGENT,
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    let res: Response;
    try {
      res = await fetch(`${server}${path}${qs}`, {
        method,
        headers,
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
    } catch (e) {
      throw new Retry(unreachable(server, call, e));
    }
    // A body cut off mid-read is a dropped connection: on a refusal the status still tells.
    const text = await res.text().catch((e: unknown) => e);
    if (typeof text !== "string" && res.ok) throw new Retry(unreachable(server, call, text));
    const read = typeof text === "string" ? text : "";
    if (!res.ok) {
      const error = refusal(server, call, res, read);
      throw transient(res.status, read) ? new Retry(error, retryAfterMs(res)) : error;
    }
    return { text: read, body: parseReply(call, read) };
  };
  return {
    server,
    get(path, query = {}) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) if (v !== undefined) params.set(k, v);
      return request({
        method: "GET",
        path,
        qs: params.size > 0 ? `?${params.toString()}` : "",
        body: undefined,
      });
    },
    post: (path, body) => request({ method: "POST", path, qs: "", body }),
  };
}
