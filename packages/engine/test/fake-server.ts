import { createHash } from "node:crypto";

/**
 * A stand-in for the PixelSlash API: records every request, answers 200 (or what `failOn` says).
 * It also holds the PNGs it is sent: `/known` names the ones it holds, and a shot sent by hash for
 * an image it does not hold is a 409 `image_unknown`, as the server's. With `batch` it also takes
 * `POST /builds/:id/snapshots/batch` and names the hashes it does not hold under `missing`; without
 * it that route is a 404, as on a server from before the endpoint. An `onlyUnchanged` batch is
 * answered with the places of the shots `unchanged` says are their baselines.
 */
export type Call = {
  method: string;
  url: string;
  auth: string | null;
  userAgent: string | null;
  body: unknown;
};

/** The hashes a `/known` call asked about. */
export function askedOf(call: Call | undefined): string[] {
  const body = call?.body;
  const asked = typeof body === "object" && body !== null && "sha256" in body ? body.sha256 : [];
  return Array.isArray(asked) ? asked.filter((h) => typeof h === "string") : [];
}

const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** The server's answer to a PUT: it keeps a PNG it is sent, and refuses a hash it does not hold. */
async function put(body: FormData, held: Set<string>): Promise<Response | undefined> {
  const file = body.get("file");
  if (file instanceof File) {
    held.add(sha256Hex(await file.bytes()));
    return undefined;
  }
  const { sha256 } = metaOf(body);
  if (sha256 && !held.has(sha256))
    return Response.json(
      {
        error: "no image with that sha256 is held by this project: send the PNG",
        code: "image_unknown",
      },
      { status: 409 },
    );
  return undefined;
}

/** The answer to a batch: a 404 without the endpoint, else the hashes it does not hold as `missing`. */
function batched(call: Call, held: Set<string>, { batch, unchanged }: Options): Response {
  if (!batch) return Response.json({ error: "not found" }, { status: 404 });
  if (asksUnchanged(call))
    return Response.json({
      unchanged: batchedOf(call).flatMap((m, i) => (unchanged?.(m) ? [i] : [])),
    });
  const hashes = batchedOf(call).flatMap((m) => (m.sha256 ? [m.sha256] : []));
  return Response.json({
    stored: hashes.filter((h) => held.has(h)).length,
    missing: hashes.filter((h) => !held.has(h)),
  });
}

/** What the stand-in answers once `failOn` has let a call through. */
async function answer(call: Call, held: Set<string>, options: Options): Promise<Response> {
  if (call.method === "POST" && call.url.endsWith("/snapshots/batch"))
    return batched(call, held, options);
  if (call.method === "POST" && call.url.endsWith("/builds")) return Response.json({ id: "b1" });
  if (call.method === "POST" && call.url.endsWith("/known"))
    return Response.json({ known: askedOf(call).filter((h) => held.has(h)) });
  if (call.method === "PUT" && call.body instanceof FormData) {
    const refusal = await put(call.body, held);
    if (refusal) return refusal;
  }
  return Response.json({ id: "x" });
}

type Meta = {
  name: string;
  sha256?: string;
  ignore?: unknown;
  ci?: { engineVersion: string; results: unknown[] };
};

/** A shot's meta as the uploader sends it: a name, and a hash when it has one. */
const isMeta = (m: unknown): m is Meta =>
  typeof m === "object" &&
  m !== null &&
  typeof Reflect.get(m, "name") === "string" &&
  ["string", "undefined"].includes(typeof Reflect.get(m, "sha256"));

type Options = { batch?: boolean; unchanged?: (meta: Meta) => boolean };

/** Whether a batch call is the upload's first one, which stores only unchanged shots. */
export const asksUnchanged = ({ body }: Call): boolean =>
  typeof body === "object" && body !== null && Reflect.get(body, "onlyUnchanged") === true;

/** The metas a batch call carried. */
export function batchedOf(call: Call | undefined): Meta[] {
  const body = call?.body;
  const sent: unknown =
    typeof body === "object" && body !== null && "snapshots" in body ? body.snapshots : [];
  if (!Array.isArray(sent)) return [];
  if (!sent.every(isMeta)) throw new Error("a batch entry is not a shot's meta");
  return sent;
}

export function fakeServer(failOn?: (call: Call) => Response | undefined, options: Options = {}) {
  const calls: Call[] = [];
  const held = new Set<string>();
  const fetch = async (url: string, init?: RequestInit) => {
    const body = init?.body;
    const headers = new Headers(init?.headers);
    const call: Call = {
      method: init?.method ?? "GET",
      url,
      auth: headers.get("authorization"),
      userAgent: headers.get("user-agent"),
      body: typeof body === "string" ? JSON.parse(body) : body,
    };
    calls.push(call);
    return failOn?.(call) ?? (await answer(call, held, options));
  };
  return { calls, fetch };
}

export function metaOf(body: unknown): Meta {
  const meta = body instanceof FormData ? body.get("meta") : null;
  if (typeof meta !== "string") throw new Error("request has no meta field");
  const parsed: unknown = JSON.parse(meta);
  if (!isMeta(parsed)) throw new Error("the meta field is not a shot's meta");
  return parsed;
}
