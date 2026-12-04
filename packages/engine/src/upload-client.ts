import { UploadError } from "./errors.ts";
import type { FetchLike } from "./figma.ts";
import { USER_AGENT } from "./version.ts";

/** The upload's one way to the API: a bounded retry and the server's answer in one line. */

export type Obj = Record<string, unknown>;

export function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * The wait before each retry: bounded, never a loop. The schedule adds up to 30 s, which outlasts
 * a LAN deploy (pixelslash-web is down for about 13 s, PS-224); a build left open by a shorter one
 * is orphaned.
 */
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];
/** Tries per request: the first, then one after each wait. */
const TRIES = RETRY_DELAYS_MS.length + 1;

/** The server's `Server-Timing` parts of one answered request: name to milliseconds. */
export type ServerParts = Record<string, number>;

/**
 * The parts of a `Server-Timing` header (`auth;dur=1.2, db;dur=3`), or none. Entries without a
 * numeric `dur` are skipped; a name is kept as sent, so a server may add parts the CLI never heard of.
 */
export function parseServerTiming(header: string | null): ServerParts | undefined {
  if (!header) return undefined;
  const parts: ServerParts = {};
  for (const entry of header.split(",")) {
    const [name, ...params] = entry.split(";").map((p) => p.trim());
    const dur = params.find((p) => p.startsWith("dur="))?.slice(4);
    const ms = dur === undefined ? Number.NaN : Number(dur);
    if (name && Number.isFinite(ms) && ms >= 0) parts[name] = (parts[name] ?? 0) + ms;
  }
  return Object.keys(parts).length > 0 ? parts : undefined;
}

export type Client = {
  fetch: FetchLike;
  base: string;
  token: string;
  warn: (message: string) => void;
  sleep: (ms: number) => Promise<void>;
  /** The clock a wait across requests is counted on. Default `Date.now`. */
  now?: () => number;
  /** The command speaking, for its errors and warnings: `check` fails as "check failed". Default `upload`. */
  verb?: "upload" | "check";
  /**
   * Told how long each request took, retries included (ob 1791): the upload's timings. `server` is
   * the `Server-Timing` of the attempt that answered, when the server sent one.
   */
  onRequest?: (step: string, ms: number, server?: ServerParts) => void;
};
/** `step` is what the CLI says failed: "open build", "upload <snapshot>", "finalize". */
export type Call = {
  step: string;
  method: string;
  path: string;
  body?: string | FormData | Uint8Array<ArrayBuffer>;
  /** A byte body's type (a bundle's `application/gzip`); a string body is always JSON. */
  contentType?: string;
  /** The reply is bytes, not JSON: a baseline image, or a bundle the renderer fetches. */
  png?: true;
  /** How long one attempt waits for its answer; past it the attempt failed and may be tried again. */
  timeoutMs?: number;
  /** When, on `client.now`'s clock, a failure the API never answered is no longer tried again. */
  deadline?: number;
};

/** One attempt's outcome: the reply, or why there is none and whether another try may get one. */
type Attempt =
  | { ok: true; body: unknown; server?: ServerParts | undefined }
  | { ok: false; message: string; transient: boolean; status?: number; code?: string };

/**
 * The server's answer in one line: the API's `{"error"}`, else the first line of the text (an
 * HTML error page from a proxy in front of the API is cut down to its text). `code` is the API's
 * error code when the answer names one (PS-424).
 */
function answer(text: string): { detail: string; fromApi: boolean; code?: string } {
  try {
    const parsed: unknown = JSON.parse(text);
    if (isObj(parsed) && typeof parsed.error === "string")
      return {
        detail: parsed.error,
        fromApi: true,
        ...(typeof parsed.code === "string" ? { code: parsed.code } : {}),
      };
    // The endpoints after the read API (ob 1729) answer `{error: {code, message}}`.
    if (isObj(parsed) && isObj(parsed.error) && typeof parsed.error.message === "string")
      return {
        detail: parsed.error.message,
        fromApi: true,
        ...(typeof parsed.error.code === "string" ? { code: parsed.error.code } : {}),
      };
  } catch {
    // Not JSON: not the API's own answer.
  }
  const plain = text
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<(head|style|script)[^]*?<\/\1>/gi, "")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l !== "");
  return { detail: (plain ?? "").slice(0, 200), fromApi: false };
}

/** A request's headers and body as sent: a string is JSON, bytes go as their `contentType`. */
function requestOf(client: Client, call: Call): RequestInit {
  const { body } = call;
  const headers: Record<string, string> = {
    authorization: `Bearer ${client.token}`,
    "user-agent": USER_AGENT,
  };
  if (typeof body === "string") headers["content-type"] = "application/json";
  else if (body instanceof Uint8Array)
    headers["content-type"] = call.contentType ?? "application/octet-stream";
  const sent = body instanceof Uint8Array ? new Blob([body]) : body;
  const init: RequestInit = { method: call.method, headers };
  if (sent !== undefined) init.body = sent;
  if (call.timeoutMs !== undefined) init.signal = AbortSignal.timeout(call.timeoutMs);
  return init;
}

/** Why a request got no answer: its own timeout, said in seconds, or the fetch's error. */
function unanswered(e: unknown, call: Call): string {
  if (!(e instanceof Error)) return String(e);
  if (e.name === "TimeoutError" && call.timeoutMs !== undefined)
    return `no answer within ${call.timeoutMs / 1000} s`;
  return e.message;
}

async function attempt(client: Client, call: Call): Promise<Attempt> {
  // Messages drop the query: a baseline image's holds its signature, which a CI log must not print.
  const shown = call.path.split("?")[0];
  let res: Response;
  try {
    const init = requestOf(client, call);
    res = await client.fetch(`${client.base}${call.path}`, init);
  } catch (e) {
    const message = `${call.method} ${client.base}${shown}: ${unanswered(e, call)}`;
    return { ok: false, message, transient: true };
  }
  if (res.ok) {
    const server = parseServerTiming(res.headers.get("server-timing"));
    return {
      ok: true,
      body: call.png ? Buffer.from(await res.arrayBuffer()) : await res.json(),
      server,
    };
  }
  const { detail, fromApi, code } = answer(await res.text().catch(() => ""));
  // The API answers every error it means with JSON. A 5xx without it, or a gateway status, came
  // from in front of the API (a proxy, a dev server) or from a Worker that died mid-request, so no
  // answer was given and another try may get one.
  const transient = [502, 503, 504].includes(res.status) || (res.status >= 500 && !fromApi);
  const message = `${call.method} ${shown} -> ${res.status} ${detail}`.trim();
  return { ok: false, message, transient, status: res.status, ...(code ? { code } : {}) };
}

/**
 * One request to the API; anything but 2xx is an UploadError naming the step and carrying the
 * server's answer. A failure the API never answered is tried again, up to TRIES in all and not
 * past the call's `deadline`: every
 * step is safe to repeat (a shot sent again replaces itself, a finalise again with the same
 * count is a no-op), and a repeated open at worst leaves an empty, unfinalised build behind.
 */
export async function send(client: Client, call: Call): Promise<unknown> {
  const started = performance.now();
  let server: ServerParts | undefined;
  try {
    const answered = await sendWithRetries(client, call);
    server = answered.server;
    return answered.body;
  } finally {
    client.onRequest?.(call.step, performance.now() - started, server);
  }
}

async function sendWithRetries(
  client: Client,
  call: Call,
): Promise<{ body: unknown; server?: ServerParts | undefined }> {
  const verb = client.verb ?? "upload";
  const now = client.now ?? Date.now;
  // Past the deadline once `wait` more has gone: the retry would start too late to send.
  const late = (wait: number) => call.deadline !== undefined && now() + wait >= call.deadline;
  // Try `n` (from 1): a transient failure waits its delay and tries again, up to TRIES.
  const tryFrom = async (
    n: number,
  ): Promise<{ body: unknown; server?: ServerParts | undefined }> => {
    const result = await attempt(client, call);
    if (result.ok) return { body: result.body, server: result.server };
    const tries = n === 1 ? "" : ` (after ${n} tries)`;
    const wait = RETRY_DELAYS_MS[n - 1] ?? 0;
    if (!result.transient || n === TRIES || late(wait))
      throw new UploadError(`${verb} failed: ${call.step}: ${result.message}${tries}`, {
        ...(result.status === undefined ? {} : { status: result.status }),
        ...(result.code === undefined ? {} : { code: result.code }),
      });
    client.warn(`${verb}: ${call.step}: ${result.message}; trying again (${n + 1}/${TRIES})`);
    await client.sleep(wait);
    return tryFrom(n + 1);
  };
  return tryFrom(1);
}

/** A PNG the API serves: a baseline image (ob 1727). */
export async function sendPng(client: Client, call: Omit<Call, "png">): Promise<Buffer> {
  return sendBytes(client, call, "no image");
}

/** Bytes the API serves (a baseline image, a bundle); `none` is the failure when the reply has none. */
export async function sendBytes(
  client: Client,
  call: Omit<Call, "png">,
  none = "no body",
): Promise<Buffer> {
  const body = await send(client, { ...call, png: true });
  if (!Buffer.isBuffer(body))
    throw new UploadError(`${client.verb ?? "upload"} failed: ${call.step}: ${none}`);
  return body;
}
