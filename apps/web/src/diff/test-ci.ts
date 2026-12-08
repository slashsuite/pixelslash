import {
  type BaselinePick,
  type CiResult,
  ENGINE_VERSION,
  measureShot,
} from "@slashsuite/pixelslash-engine/ci-diff";
import type { DiffSummary } from "@slashsuite/pixelslash-engine/diff";
import { and, eq } from "drizzle-orm";
import { expect } from "vitest";
import { call, idOf, setup } from "#/api/test-support";
import type { ApiDeps } from "#/api/handler";
import { setDiffLocation } from "#/db/orgs";
import { type IgnoreRect, builds, snapshots } from "#/db/schema";
import { sha } from "./test-builds";

/**
 * A project that diffs in CI (ob 1727), driven through the API as `pixelslash upload` drives it.
 * The CLI's half is the engine's own `measureShot` against the server's pick, so what a test
 * checks is what a real CLI sends.
 */

export const KEY = { name: "pricing", platform: "linux", browser: "chromium", viewport: "64x48" };
export const META = {
  ...KEY,
  theme: "light",
  tags: [],
  diff: {},
  ignore: [],
  fingerprint: { image: "version:1", browser: "chromium 148", fonts: "sha256:f" },
};

type Meta = Omit<typeof META, "ignore"> & { ignore: IgnoreRect[]; flaky?: "skip" };

export type Held = Awaited<ReturnType<typeof setup>>;

/** The diff a `ci` finalise must never reach. */
export const noDiff = () => {
  throw new Error("the server diffed a ci build");
};

type CiSent = { baselineId: string; status: string; diffResult: DiffSummary };

export type Run = {
  branch: string;
  commit: string;
  mergeBase?: string;
  ancestors?: string[];
  png: Uint8Array<ArrayBuffer>;
  /** The ignore areas the shot declares. */
  ignore?: IgnoreRect[];
  /** The policy the shot's config gives it once its key is marked flaky. */
  flaky?: "skip";
  /** The name of a second shot sent beside it, one no baseline holds: it is `new`, so it waits. */
  beside?: string;
  /** What captured the shot, when not `META`'s environment. */
  fingerprint?: typeof META.fingerprint;
  /** Replace what the CLI measured before it is sent; `undefined` sends no `ci` at all. */
  tamper?: ((results: CiSent[]) => CiSent[] | undefined) | undefined;
};

/** Read a signed image URL back out of the test's blob store, as the CLI fetches it. */
function fetcher(held: Held) {
  return async (picked: { image_url: string }) => {
    const key = decodeURIComponent(new URL(picked.image_url).pathname.replace(/^\/images\//, ""));
    const bytes = held.blobs.data.get(key);
    if (!bytes) throw new Error(`no blob at ${key}`);
    return Buffer.from(bytes);
  };
}

async function start(deps: ApiDeps, token: string, spec: Run): Promise<string> {
  const started = await call(
    deps,
    "POST /api/v1/builds",
    token,
    JSON.stringify({
      commitSha: spec.commit,
      branch: spec.branch,
      mergeBaseSha: spec.mergeBase ?? null,
      ancestorShas: spec.ancestors ?? [],
      clientDiff: true,
    }),
  );
  expect(started.status).toBe(201);
  return idOf(started);
}

async function pickOf(deps: ApiDeps, token: string, buildId: string, meta: Meta) {
  const res = await call(
    deps,
    `POST /api/v1/builds/${buildId}/baselines`,
    token,
    JSON.stringify({ keys: [{ ...KEY, theme: "light", fingerprint: meta.fingerprint }] }),
  );
  expect(res.status).toBe(200);
  const body: { baselines: BaselinePick[] } = await res.json();
  const pick = body.baselines[0];
  if (!pick) throw new Error("no pick");
  return pick;
}

/** The upload's form: the shot, and what the CLI measured (after `tamper`) with each mask. */
function formOf(spec: Run, meta: Meta, measured: CiResult[]): FormData {
  const sent: CiSent[] = measured.map(({ baselineId, status, diffResult }) => ({
    baselineId,
    status,
    diffResult,
  }));
  const results = spec.tamper ? spec.tamper(sent) : sent;
  const form = new FormData();
  const ci = results?.length ? { engineVersion: ENGINE_VERSION, results } : undefined;
  form.set("meta", JSON.stringify({ ...meta, ...(ci && { ci }) }));
  form.set("file", new File([spec.png.slice()], "shot.png", { type: "image/png" }));
  // Each result sent carries the mask the CLI made for the one it replaced.
  for (const [i, r] of (results ?? []).entries()) {
    const mask = Uint8Array.from(measured[i]?.mask ?? []);
    form.set(`diff:${r.baselineId}`, new File([mask], "diff.png", { type: "image/png" }));
  }
  return form;
}

/** The first half of an upload: the build opened, its pick asked for and the shot measured. */
export async function begin(held: Held, token: string, spec: Run, deps: ApiDeps = held.deps) {
  const id = await start(deps, token, spec);
  const meta: Meta = {
    ...META,
    ignore: spec.ignore ?? [],
    fingerprint: spec.fingerprint ?? META.fingerprint,
    ...(spec.flaky && { flaky: spec.flaky }),
  };
  const pick: BaselinePick = await pickOf(deps, token, id, meta);
  const measured = await measureShot(meta, Buffer.from(spec.png), pick, fetcher(held));
  return { held, token, spec, deps, id, meta, pick, measured };
}

/** The second half: what `begin` measured sent, and the build finalised. */
export async function send(begun: Awaited<ReturnType<typeof begin>>) {
  const { held, token, spec, deps, id, meta, pick, measured } = begun;
  const form = formOf(spec, meta, measured);
  const put = await call(deps, `PUT /api/v1/builds/${id}/snapshots`, token, form);
  expect(put.status).toBe(200);
  if (spec.beside !== undefined) {
    const other = formOf(spec, { ...meta, name: spec.beside }, []);
    expect((await call(deps, `PUT /api/v1/builds/${id}/snapshots`, token, other)).status).toBe(200);
  }
  const done = await call(
    deps,
    `POST /api/v1/builds/${id}/finalize`,
    token,
    JSON.stringify({ snapshots: spec.beside === undefined ? 1 : 2 }),
  );
  const [row] = await held.db
    .select()
    .from(snapshots)
    .where(and(eq(snapshots.buildId, id), eq(snapshots.name, KEY.name)));
  if (!row) throw new Error("no shot");
  const [build] = await held.db.select().from(builds).where(eq(builds.id, id));
  return { id, done, row, build, pick, measured };
}

/** One build of one shot, as `pixelslash upload` makes it: start, pick, measure, send, finalise. */
export async function run(held: Held, token: string, spec: Run, deps: ApiDeps = held.deps) {
  return send(await begin(held, token, spec, deps));
}

/** The `acme` project diffs in CI; `other` stays on the server. */
export async function ciProject() {
  const held = await setup();
  await setDiffLocation(held.db, held.acme.user.id, held.acme.project.id, "ci");
  return held;
}

export const branch = (commit: number, png: Uint8Array<ArrayBuffer>) => ({
  branch: "feat/x",
  commit: sha(commit),
  mergeBase: sha(1),
  png,
});
