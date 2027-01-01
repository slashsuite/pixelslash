import { join } from "node:path";
import type { BaselinePick, DiffLocation } from "./ci-diff.ts";
import type { ChangeNoter } from "./change-note.ts";
import { DEFAULT_FLAKE_RETRIES } from "./config-flake.ts";
import { isHttpUrl } from "./routes.ts";
import { UploadError, UsageError } from "./errors.ts";
import type { FetchLike } from "./figma.ts";
import { FINALIZE_TIMEOUT_MS } from "./finalize-timing.ts";
import { type FlakeOutcome, clearFlakeOutput, flakePass } from "./flake-upload.ts";
import { type GitContext, type GitOptions, gitContext } from "./git.ts";
import { identity, readManifest } from "./manifest.ts";
import type { Shoot, SnapshotEntry, SnapshotManifest } from "./snapshot.ts";
import {
  loadNow,
  requestLog,
  timingsToSend,
  type UploadRun,
  type ShotTiming,
  type Timings,
} from "./timings.ts";
import { type Client, isObj, send } from "./upload-client.ts";
import { checkOutcome, finalise } from "./upload-finalise.ts";
import { readShot } from "./upload-form.ts";
import { pickShots } from "./upload-pick.ts";
import { shotSender } from "./upload-send.ts";
import { withDiffPool } from "./diff-pool.ts";
import { changeNote, measurePng, sameAsBaselines } from "./upload-measure.ts";
import { knownImages } from "./upload-known.ts";

const CONCURRENCY = 4;
export type UploadOptions = {
  dir: string;
  server: string;
  token: string;
  git: Omit<GitOptions, "env" | "warn">;
  /** The project to open the build in: required with a personal token, which reaches several. */
  projectId?: string | undefined;
  /** The subproject of that project to open the build in, by name; none opens it in the project. */
  subproject?: string | undefined;
  /**
   * How many more times a shot that differs from its baseline is captured (ob 1737); 0 turns it
   * off. Default 2. It needs `recapture`: without one nothing is captured again.
   */
  flakeRetries?: number | undefined;
  /** The CLI's own timings so far, such as its capture; sent with the build at finalize (ob 1791). */
  timings?: Timings | undefined;
  /** The author's brief (PS-232), sent with the build when given; never written to the manifest. */
  brief?: string | undefined;
};

/** How far an upload got, filled in as it goes (PS-223), so a failure can say what reached the server. */
export type UploadProgress = {
  /** A build was opened on the server. */
  opened: boolean;
  /** The id the server gave the build, set when it answers "open build" (PS-343). */
  buildId?: string;
  /** Shots through the local step before their upload, with or without a baseline to diff against. */
  measured: number;
  /** Shots that differ from their baseline; absent when this upload does not diff them itself. */
  changed?: number;
  /** Re-captures that gave a shot: the flake retries and the fresh-page re-shots. */
  recaptured: number;
  /** Shots the server has answered for. */
  sent: number;
  total: number;
  /** The finalise was answered: the build is complete. */
  finalised: boolean;
};

export const newUploadProgress = (): UploadProgress => ({
  opened: false,
  measured: 0,
  recaptured: 0,
  sent: 0,
  total: 0,
  finalised: false,
});

export type UploadDeps = {
  /** Filled in by `uploadSnapshots` as it goes. */
  progress?: UploadProgress;
  fetch?: FetchLike;
  env?: NodeJS.ProcessEnv;
  /** Where the git checkout and the config are looked for. Default: the process's. */
  cwd?: string;
  warn?: (message: string) => void;
  /** How a retry waits. Default: a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** The clock the finalise budget is counted on. Default: `Date.now`. */
  now?: () => number;
  /** How long one finalise request waits for its answer. Default: `FINALIZE_TIMEOUT_MS`. */
  finalizeTimeoutMs?: number;
  /**
   * Capture a manifest entry again, the same way it was captured; `undefined` when the config no
   * longer has its route or variant. Without it, a changed shot is uploaded as captured.
   */
  recapture?: (e: SnapshotEntry) => Promise<Shoot | undefined>;
  /**
   * How many re-captures may run at once (PS-447): the capture concurrency of the session that
   * `recapture` shoots on. Default 1.
   */
  recaptureConcurrency?: number | undefined;
  /**
   * The shots (`identity`) captured on a pooled preview page (PS-445). Each is measured whatever
   * the retries, and kept only where it equals its baseline: one that differs, or has none, is shot
   * again through `recapture` on a fresh page, and that PNG replaces it on disk and in the upload.
   * Ignored without `recapture`.
   */
  reused?: ReadonlySet<string> | undefined;
  /**
   * `upload --judge` (ob 1745): a sentence for each shot that changed, sent as its `changeNote`.
   * Each shot with a baseline is then measured here, whatever the project's diff location, to know
   * which changed; the sentence is read on the review pages and decides nothing.
   */
  describe?: ChangeNoter;
};

export type UploadResult = {
  buildId: string;
  snapshots: number;
  /** How many shots from a pooled preview page were shot again on a fresh page (PS-445). */
  reshot: number;
  git: GitContext;
  /**
   * The run's timings (ob 1791): the CLI's own plus this upload's, finalize included. The server
   * was sent the same figures up to the finalize, which cannot include its own duration, and
   * without `recapture`.
   */
  timings: Timings;
} & FlakeOutcome;

export type OpenBuild = {
  id: string;
  /** Where the project diffs; absent from a server from before ob 1727, which always diffs itself. */
  diffLocation: DiffLocation | undefined;
  /** Whether the server stores unchanged shots from their hashes alone; absent from an older one. */
  settlesUnchanged?: boolean;
};

/**
 * `clientDiff` says this CLI can measure: a project that diffs in CI refuses one that cannot.
 * `extra` goes in the same body: a bundle upload's `render`.
 */
export async function openBuild(
  client: Client,
  ctx: GitContext,
  opts: Pick<UploadOptions, "projectId" | "subproject" | "brief">,
  extra: Record<string, unknown> = { clientDiff: true },
): Promise<OpenBuild> {
  const { projectId, subproject, brief } = opts;
  const body = await send(client, {
    step: "open build",
    method: "POST",
    path: "/api/v1/builds",
    body: JSON.stringify({
      ...ctx,
      ...(projectId ? { projectId } : {}),
      ...(subproject ? { subproject } : {}),
      ...(brief ? { brief } : {}),
      ...extra,
    }),
  });
  if (!isObj(body) || typeof body.id !== "string")
    throw new UploadError("upload failed: server did not return a build id");
  const at = body.diffLocation;
  return {
    id: body.id,
    diffLocation: at === "ci" || at === "server" ? at : undefined,
    settlesUnchanged: body.settlesUnchanged === true,
  };
}

/** What the upload adds to the timings it sends: its shots' steps, its worker count and the load it began at. */
const uploadRun = (shots: ShotTiming[], count: number, loadStart: number): UploadRun => ({
  shots,
  workers: { upload: Math.max(1, Math.min(CONCURRENCY, count)) },
  loadStart,
});

/**
 * Send a shot dir to a PixelSlash server: open a build, upload each PNG, finalise.
 * The only network this package does for a page shot, and only to `server`. If anything
 * fails the build is left open on the server (unfinalised, uncounted) and this throws.
 */
export async function uploadSnapshots(
  opts: UploadOptions,
  deps: UploadDeps = {},
): Promise<UploadResult> {
  const env = deps.env ?? process.env;
  const warn = deps.warn ?? (() => {});
  let ctx: GitContext | undefined;
  const result = await sendShots(opts, deps, async (client) => {
    ctx = await gitContext({ ...opts.git, env, warn });
    return openBuild(client, ctx, opts);
  });
  if (!ctx) throw new UploadError("upload failed: no git context");
  return { ...result, git: ctx };
}

/** Where the render of a bundle sends its shots: a build the CLI already opened (`upload --bundle`). */
export type IntoBuild = Omit<UploadOptions, "git" | "projectId" | "subproject" | "brief"> & {
  build: OpenBuild;
};

/**
 * `uploadSnapshots` into a build that is already open, as the bundle renderer does with the build
 * the CLI opened for it: no git context is read and no build opened; every shot, the flaky-shot pass and
 * the finalise go as for any upload.
 */
export function uploadIntoBuild(
  opts: IntoBuild,
  deps: UploadDeps = {},
): Promise<Omit<UploadResult, "git">> {
  return sendShots(opts, deps, () => Promise.resolve(opts.build));
}

/** The client an upload's requests go through, each one recorded in `log`. */
function uploadClient(
  opts: Pick<UploadOptions, "server" | "token">,
  deps: UploadDeps,
  log: ReturnType<typeof requestLog>,
): Client {
  return {
    fetch: deps.fetch ?? globalThis.fetch.bind(globalThis),
    base: opts.server.replace(/\/+$/, ""),
    token: opts.token,
    warn: deps.warn ?? (() => {}),
    sleep: deps.sleep ?? ((ms) => Bun.sleep(ms)),
    ...(deps.now ? { now: deps.now } : {}),
    onRequest: (step, ms, server) => log.record(step, ms, server),
  };
}

async function sendShots(
  opts: Omit<UploadOptions, "git">,
  deps: UploadDeps,
  open: (client: Client) => Promise<OpenBuild>,
): Promise<Omit<UploadResult, "git">> {
  if (!isHttpUrl(opts.server))
    throw new UsageError(`server must be an http(s) URL: ${opts.server}`);
  const started = performance.now();
  const loadStart = loadNow();
  const manifest = await readManifest(opts.dir);
  const progress = deps.progress ?? newUploadProgress();
  progress.total = manifest.snapshots.length;
  const warn = deps.warn ?? (() => {});
  const log = requestLog();
  const client = uploadClient(opts, deps, log);
  const build = await open(client);
  const { id, diffLocation } = build;
  progress.opened = true;
  progress.buildId = id;
  const shots = { dir: opts.dir, entries: manifest.snapshots };
  const { settled, left, picks, settles, ci } = await pickShots(client, build, shots, (count) => {
    progress.measured += count;
    progress.sent += count;
  });
  const flakes = flakePass({
    dir: opts.dir,
    retries: opts.flakeRetries ?? DEFAULT_FLAKE_RETRIES,
    recapture: deps.recapture,
    concurrency: deps.recaptureConcurrency,
    onRecaptured: () => progress.recaptured++,
    warn,
  });
  await clearFlakeOutput(opts.dir);
  const known = await knownImages(client, id, left);
  const pooled = pooledOf(deps);
  const queue = left.map(({ e }, i) => ({ e, pick: picks[i], pooled: pooled(e) }));
  const stop = { on: false };
  const measuring = needsMeasure(ci, flakes.retries, deps.describe);
  if (measuring && diffLocation) progress.changed = 0;
  const timed: ShotTiming[] = Array.from(settled, (e) => {
    if (measuring) flakes.measured();
    return { name: identity(e) };
  });
  const sender = shotSender(client, id, { dir: opts.dir, known, sent: () => progress.sent++ });
  const run = { flakes, describe: deps.describe, warn, progress };
  // Takes the next shot off the shared queue until it is empty or the run stops.
  const worker = async (): Promise<void> => {
    const next = queue.shift();
    if (!next || stop.on) return;
    const shot = await measureOne(client, { ...next, dir: opts.dir, ci, settles, measuring }, run);
    progress.measured++;
    timed.push(shot.timing);
    await sender.send(shot);
    return worker();
  };
  // One diff pool across the workers, so the cap holds over every shot they measure at once.
  await withDiffPool(() => runWorkers(worker, stop));
  await sender.flush();
  await saveReshot(opts.dir, manifest, flakes.reshot());
  const runTimings = uploadRun(timed, manifest.snapshots.length, loadStart);
  const sent = timingsToSend(opts.timings, started, log.finish(), runTimings);
  const timeoutMs = deps.finalizeTimeoutMs ?? FINALIZE_TIMEOUT_MS;
  const done = await finalise(client, id, {
    count: manifest.snapshots.length,
    timings: sent,
    timeoutMs,
  });
  progress.finalised = true;
  checkOutcome(id, done);
  const outcome = await flakes.finish(manifest.snapshots);
  const timings = timingsToSend(opts.timings, started, log.finish(), runTimings);
  const recapture = flakes.recaptureTiming();
  return {
    buildId: id,
    snapshots: manifest.snapshots.length,
    reshot: flakes.reshot(),
    timings: { ...timings, ...(recapture && { recapture }) },
    ...outcome,
  };
}

/**
 * Read one shot, measure it as far as this upload needs, and gather what its PUT or batch item
 * carries. A server project measures at finalise; here its diff only decides whether to re-capture
 * and what the judge describes, and is never sent as the shot's result. A shot from a pooled preview
 * page (PS-445) is kept only when it is byte for byte its baseline; otherwise, or with no baseline,
 * it is shot again on a fresh page, and that PNG is the shot from then on: on disk, in the upload,
 * in the measure and as the first run the flaky-shot check compares with.
 */
async function measureOne(
  client: Client,
  shot: {
    e: SnapshotEntry;
    pick: BaselinePick | undefined;
    dir: string;
    ci: boolean;
    settles: boolean;
    measuring: boolean;
    pooled: boolean;
  },
  run: {
    flakes: ReturnType<typeof flakePass>;
    describe: ChangeNoter | undefined;
    warn: (m: string) => void;
    progress: UploadProgress;
  },
) {
  const { e, pick, ci, settles, pooled } = shot;
  const { flakes, progress } = run;
  const read = await readShot(shot.dir, e);
  const { file, metrics } = read;
  const mains = new Map<string, Buffer>();
  const timing: ShotTiming = { name: identity(e) };
  const { measuring } = shot;
  let png: Buffer = read.png;
  if (pooled && !(await sameAsBaselines(client, pick, png, mains))) {
    const fresh = await flakes.fresh(e);
    png = fresh.png;
    e.ignore = fresh.ignore;
    await Bun.write(file, png);
  }
  const m = await measurePng(client, { e, png, pick, ci, settles, measuring, mains }, timing);
  if (m.counted) flakes.measured();
  const { changed, results, hash } = m;
  if (changed) progress.changed = (progress.changed ?? 0) + 1;
  const flake = changed ? await flakes.check(e, png) : undefined;
  const note = await changeNote(run.describe, { e, file, changed, mains }, run.warn, timing);
  return { e, png, hash, timing, extras: { results: ci ? results : [], flake, note, metrics } };
}

/** A shot shot again on a fresh page has that page's ignore boxes: the manifest says so too (PS-445). */
async function saveReshot(dir: string, manifest: SnapshotManifest, reshot: number): Promise<void> {
  if (reshot > 0)
    await Bun.write(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

/** Whether a shot was taken on a pooled preview page; none is without `recapture` to shoot it fresh (PS-445). */
const pooledOf = (deps: UploadDeps) => (e: SnapshotEntry) =>
  deps.recapture !== undefined && deps.reused?.has(identity(e)) === true;

/** Whether a shot is measured here: a CI diff sends it, a re-capture or the judge reads it. */
const needsMeasure = (ci: boolean, retries: number, describe: ChangeNoter | undefined) =>
  ci || retries > 0 || describe !== undefined;

/**
 * Run `CONCURRENCY` workers to the end. One failure stops the rest pulling more and is thrown once
 * they have all settled, so the progress a crash reports (PS-223) is final, not still moving.
 */
async function runWorkers(worker: () => Promise<void>, stop: { on: boolean }): Promise<void> {
  const settled = await Promise.allSettled(
    Array.from({ length: CONCURRENCY }, () =>
      worker().catch((e) => {
        stop.on = true;
        throw e;
      }),
    ),
  );
  for (const r of settled) if (r.status === "rejected") throw r.reason;
}
