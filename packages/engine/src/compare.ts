import { copyFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Browser } from "playwright";
import type { BrowserName } from "./config.ts";
import {
  capturePair,
  launchBrowser,
  shotPair,
  type CapturePage,
  type PairSteps,
} from "./capture.ts";
import type { DiffOptions, IgnoreRect } from "./diff.ts";
import { withDiffPool } from "./diff-pool.ts";
import { UsageError } from "./errors.ts";
import type { FetchLike } from "./figma.ts";
import {
  bunSpawn,
  judgePage,
  pngNames,
  resolveJudge,
  type SpawnProc,
  type Violation,
} from "./judge.ts";
import { renderIndex, renderPixelReport, renderReport, type RouteRow } from "./report.ts";
import { joinOrigin, routeOutNames, routeSlug } from "./routes.ts";
import { writeRunFiles, writeRunTimings, type RunManifest } from "./run.ts";
import { withTimings } from "./report-timings.ts";
import { buildTimings, elapsed, timed, type ShotTiming, type Timings } from "./timings.ts";
import { inOrder } from "./in-order.ts";

export type Deps = {
  spawn?: SpawnProc;
  fetch?: FetchLike;
  env?: NodeJS.ProcessEnv;
  which?: (bin: string) => string | null;
  capture?: CapturePage;
};

/** One comparison: a URL pair, a PNG pair or (with `routes`) PNG dirs, optionally judged against `ds`. */
export type CompareOptions = {
  live: string | undefined;
  local: string | undefined;
  livePng: string | undefined;
  localPng: string | undefined;
  livePngDir: string | undefined;
  localPngDir: string | undefined;
  routes: string[] | undefined;
  ds: string | undefined;
  out: string;
  width: number;
  /** The browser a `--live`/`--local` pair is shot in; Chromium when left out. PNG inputs are not captured, so it does not apply to them. */
  browser?: BrowserName;
  label: string | undefined;
  /** Diff options for this run; keys left out take the engine default. */
  diff: DiffOptions;
  /** Areas (image px) skipped by the diff in both shots and hatched in the report. */
  ignore: IgnoreRect[];
};

type SkippedRoute = { route: string; reason: string };

export type CompareResult = {
  already: Violation[];
  fresh: Violation[];
  reportPath: string;
  skipped: boolean;
  /** Why the judge was skipped, when it was: "no judge", or the named reason a configured one failed. */
  skipReason?: string;
  /**
   * `compareRoutes` only: every route whose judge was skipped, with its reason. `skipped` is then true
   * only when every route was skipped, and `skipReason` is the first skipped route's reason.
   */
  skippedRoutes?: SkippedRoute[];
  manifest?: RunManifest;
  out: string;
  changedPixels?: number;
  /** Where the time went (ob 1791): also in `manifest.json` and the report. */
  timings?: Timings;
};

type Verdict = { already: Violation[]; fresh: Violation[]; skipped: boolean; skipReason?: string };

/** Every route of a `--routes` run, sharing one diff pool. */
export function compareRoutes(opts: CompareOptions, deps: Deps = {}): Promise<CompareResult> {
  return withDiffPool(() => routesIn(opts, deps));
}

async function routesIn(opts: CompareOptions, deps: Deps): Promise<CompareResult> {
  const started = performance.now();
  const routes = opts.routes ?? [];
  const pixel = !opts.ds;
  await mkdir(opts.out, { recursive: true });
  const launching = performance.now();
  const browser = await routeBrowser(opts, deps);
  const browserLaunchMs = browser ? elapsed(launching) : undefined;
  const rows: RouteRow[] = [];
  const shots: ShotTiming[] = [];
  const already: Violation[] = [];
  const fresh: Violation[] = [];
  const skippedRoutes: SkippedRoute[] = [];
  try {
    await inOrder(routeOutNames(routes), async ({ path, name }) => {
      const one = await compare(routeOptions(opts, path, name), deps, browser, path);
      rows.push(routeRow(path, name, one));
      shots.push(...(one.timings?.shots ?? []));
      already.push(...one.already);
      fresh.push(...one.fresh);
      noteSkip(skippedRoutes, path, one);
      return true;
    });
  } finally {
    await browser?.close();
  }
  const reportPath = join(opts.out, "index.html");
  const timings = buildTimings(started, shots, browserLaunchMs);
  await Bun.write(reportPath, withTimings(renderIndex(rows, pixel), timings));
  const skips = skipFields(skippedRoutes, routes.length);
  const result: CompareResult = { already, fresh, reportPath, out: opts.out, timings, ...skips };
  if (pixel) result.changedPixels = rows.reduce((n, r) => n + r.changedPixels, 0);
  return result;
}

function noteSkip(into: SkippedRoute[], route: string, one: CompareResult): void {
  if (one.skipped) into.push({ route, reason: one.skipReason ?? "no judge" });
}

/**
 * The run's skip state. One route's skip must not hide another's verdict, so `skipped` is true only
 * when every route was skipped. `skipReason` (the first skipped route's) and `skippedRoutes` are left
 * off when no route was skipped.
 */
function skipFields(
  skippedRoutes: SkippedRoute[],
  routeCount: number,
): Pick<CompareResult, "skipped" | "skipReason" | "skippedRoutes"> {
  const skipped = routeCount > 0 && skippedRoutes.length === routeCount;
  const first = skippedRoutes[0];
  return first ? { skipped, skipReason: first.reason, skippedRoutes } : { skipped };
}

function routeBrowser(opts: CompareOptions, deps: Deps): Promise<Browser | undefined> | undefined {
  return opts.live && opts.local && !deps.capture ? launchBrowser(opts.browser) : undefined;
}

function routeRow(path: string, slug: string, one: CompareResult): RouteRow {
  return {
    path,
    slug,
    already: one.already.length,
    fresh: one.fresh.length,
    skipped: one.skipped,
    skipReason: one.skipReason,
    changedPixels: one.manifest?.changedPixels ?? 0,
  };
}

function routeOptions(opts: CompareOptions, path: string, name: string): CompareOptions {
  // PNG inputs keep their route slug: a route's input name does not change when its output does.
  const slug = routeSlug(path);
  return {
    ...opts,
    live: opts.live ? joinOrigin(opts.live, path) : undefined,
    local: opts.local ? joinOrigin(opts.local, path) : undefined,
    livePng: opts.livePngDir ? join(opts.livePngDir, `${slug}.png`) : undefined,
    localPng: opts.localPngDir ? join(opts.localPngDir, `${slug}.png`) : undefined,
    routes: undefined,
    out: join(opts.out, name),
  };
}

async function dsComponents(ds: string): Promise<string[]> {
  if (!existsSync(ds)) throw new UsageError(`ds dir not found: ${ds}`);
  const components = await pngNames(ds);
  if (components.length === 0) throw new UsageError(`no png rasters in ${ds}`);
  return components;
}

async function takeShots(
  opts: CompareOptions,
  deps: Deps,
  browser: Browser | undefined,
): Promise<PairSteps | undefined> {
  const liveDest = join(opts.out, "live.png");
  const localDest = join(opts.out, "local.png");
  if (opts.livePng && opts.localPng) {
    if (!existsSync(opts.livePng)) throw new UsageError(`live-png not found: ${opts.livePng}`);
    if (!existsSync(opts.localPng)) throw new UsageError(`local-png not found: ${opts.localPng}`);
    await copyFile(opts.livePng, liveDest);
    await copyFile(opts.localPng, localDest);
    return undefined;
  }
  if (!opts.live || !opts.local) throw new UsageError("need --live URL --local URL");
  const pair = { liveUrl: opts.live, localUrl: opts.local, liveDest, localDest };
  if (browser) return { steps: await shotPair(browser, pair, opts.width) };
  return capturePair(pair, opts.width, deps.capture, opts.browser);
}

async function judgePair(
  out: string,
  ds: string,
  components: string[],
  deps: Deps,
): Promise<Verdict> {
  const kind = resolveJudge(deps);
  if (kind == null) return { already: [], fresh: [], skipped: true, skipReason: "no judge" };
  const input = { dsDir: ds, components, spawn: deps.spawn ?? bunSpawn, kind };
  const already = await judgePage(join(out, "live.png"), input);
  const localHits = await judgePage(join(out, "local.png"), input);
  const liveNames = new Set(already.map((v) => v.component));
  return { already, fresh: localHits.filter((v) => !liveNames.has(v.component)), skipped: false };
}

/** The pair's one shot timing: its diff, and its capture with the capture's parts when it shot. */
function pairShot(
  name: string,
  diffMs: number,
  opts: CompareOptions,
  captured: { ms: number; value: PairSteps | undefined },
): ShotTiming {
  const shot: ShotTiming = { name, diffMs, ...captured.value?.steps };
  // Existing PNGs are only copied: no capture happened, so no capture timing.
  if (!(opts.livePng && opts.localPng)) shot.captureMs = captured.ms;
  return shot;
}

/** The browser a pair was shot in, for the report; PNG inputs were shot elsewhere, so none. */
function shotIn(opts: CompareOptions): BrowserName | undefined {
  return opts.live && opts.local ? (opts.browser ?? "chromium") : undefined;
}

export async function compare(
  opts: CompareOptions,
  deps: Deps = {},
  browser?: Browser,
  routePath?: string,
): Promise<CompareResult> {
  const started = performance.now();
  const components = opts.ds ? await dsComponents(opts.ds) : [];

  await mkdir(opts.out, { recursive: true });
  const captured = await timed(() => takeShots(opts, deps, browser));

  const main = Buffer.from(await Bun.file(join(opts.out, "live.png")).arrayBuffer());
  const branch = Buffer.from(await Bun.file(join(opts.out, "local.png")).arrayBuffer());
  const written = await writeRunFiles(opts.out, {
    main,
    branch,
    label: opts.label,
    diff: opts.diff,
    ignore: { main: opts.ignore, branch: opts.ignore },
  });
  const manifest = written.manifest;
  const shot = pairShot(routePath ?? "page", written.diffMs, opts, captured);
  const launched = captured.value?.browserLaunchMs;

  const reportPath = join(opts.out, "report.html");
  if (!opts.ds) {
    const timings = buildTimings(started, [shot], launched);
    const html = renderPixelReport({
      path: routePath,
      changedPixels: manifest.changedPixels,
      changed: manifest.changed,
      diff: opts.diff,
      regions: manifest.regions,
      specks: manifest.specks,
      ignoredPixels: manifest.ignoredPixels,
      ignored: manifest.ignored,
      settledBy: manifest.settledBy,
      browser: shotIn(opts),
      main: written.main,
      branch: written.branch,
    });
    await Bun.write(reportPath, withTimings(html, timings));
    await writeRunTimings(opts.out, manifest, timings);
    return {
      already: [],
      fresh: [],
      reportPath,
      skipped: false,
      manifest,
      out: opts.out,
      timings,
    };
  }

  const ds = opts.ds;
  const judged = await timed(() => judgePair(opts.out, ds, components, deps));
  const verdict = judged.value;
  // A run with no judge has no judge timing, not 0.
  if (!verdict.skipped) shot.judgeMs = judged.ms;
  const timings = buildTimings(started, [shot], launched);
  const dsOut = join(opts.out, "ds");
  await mkdir(dsOut, { recursive: true });
  await inOrder(components, async (name) => {
    await copyFile(join(ds, name), join(dsOut, name));
    return true;
  });
  await Bun.write(
    reportPath,
    withTimings(
      renderReport({
        already: verdict.already,
        fresh: verdict.fresh,
        components,
        // "no judge" keeps the report as it was; a judge that was configured and failed is said.
        skipReason: verdict.skipReason === "no judge" ? undefined : verdict.skipReason,
      }),
      timings,
    ),
  );
  await writeRunTimings(opts.out, manifest, timings);
  return { ...verdict, reportPath, manifest, out: opts.out, timings };
}
