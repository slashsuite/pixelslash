import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CaptureError, CaptureTimeout, UsageError } from "./errors.ts";
import { type FlakeCheck, type FlakeRecord, checkFlake } from "./flake.ts";
import { renderFlakeReport } from "./flake-report.ts";
import { identity } from "./manifest.ts";
import type { Shoot, SnapshotEntry } from "./snapshot.ts";
import { inOrder } from "./in-order.ts";
import { elapsed, type RecaptureTiming } from "./timings.ts";

/**
 * Where a flaky shot's later runs are saved in the shot dir. `@` is outside the route and
 * story name alphabet, so no shot's own dir can be called this.
 */
const FLAKE_DIR = "@flake";

/** A shot whose captures disagreed: the record sent with it, and its runs saved beside the dir. */
export type FlakyShot = { entry: SnapshotEntry; record: FlakeRecord; files: string[] };

/** A shot that differed from its baseline but could not be captured again, and why. */
export type SkippedShot = { entry: SnapshotEntry; why: string };

export type FlakeOutcome = {
  /** Shots that differed from their baseline, were captured again, and disagreed with themselves. */
  flaky: FlakyShot[];
  /** Shots that differed from their baseline, were captured again, and every capture agreed. */
  changed: SnapshotEntry[];
  /** Shots that differed from their baseline and were uploaded without being captured again. */
  skipped: SkippedShot[];
  /** `dir/report.html`, written whenever a changed shot could be captured again. */
  report: string | undefined;
};

type Rechecked = { e: SnapshotEntry; flake: FlakeCheck };

/** Remove what an earlier upload wrote into the dir, so a report never outlives its run. */
export async function clearFlakeOutput(dir: string): Promise<void> {
  await rm(join(dir, FLAKE_DIR), { recursive: true, force: true });
  await rm(join(dir, "report.html"), { force: true });
}

/** A flaky shot's re-captures as `@flake/<file>.run<N>.png` in the dir, for the local report. */
async function saveRuns(dir: string, rechecked: Rechecked[]): Promise<FlakyShot[]> {
  const flaky: FlakyShot[] = [];
  await inOrder(rechecked, async ({ e, flake }) => {
    if (!flake.flaky) return true;
    const files: string[] = [];
    await inOrder(flake.retries, async (r) => {
      const file = `${FLAKE_DIR}/${e.file.replace(/\.png$/i, "")}.run${r.run}.png`;
      await mkdir(dirname(join(dir, file)), { recursive: true });
      await Bun.write(join(dir, file), r.png);
      files.push(file);
      return true;
    });
    flaky.push({ entry: e, record: flake.record, files });
    return true;
  });
  return flaky;
}

/**
 * `slot(work)` runs through at most `limit` slots at once (at least 1); `alone(work)` takes every
 * slot, so it starts once the work before it has finished and nothing starts beside it. Waiters go
 * in turn: work queued after an `alone` waits for it.
 */
function limiter(limit: number) {
  const max = Math.max(1, Math.floor(limit));
  let used = 0;
  const waiting: { need: number; go: () => void }[] = [];
  const pump = () => {
    for (let w = waiting[0]; w && used + w.need <= max; w = waiting[0]) {
      waiting.shift();
      used += w.need;
      w.go();
    }
  };
  const run =
    (need: number) =>
    async <T>(work: () => Promise<T>): Promise<T> => {
      if (waiting.length > 0 || used + need > max)
        await new Promise<void>((go) => waiting.push({ need, go }));
      else used += need;
      try {
        return await work();
      } finally {
        used -= need;
        pump();
      }
    };
  return { max, slot: run(1), alone: run(max) };
}

type Recapture = (e: SnapshotEntry) => Promise<Shoot | undefined>;

/**
 * `shoot`, telling `onShot` of each call that gave a shot. `busyMs` is the time during which at least
 * one call was running, a failed capture included; undefined when every call was refused before it
 * shot anything (another machine's shot, a route the config no longer names) or there was none.
 */
function timedRecapture(shoot: Recapture | undefined, onShot: (() => void) | undefined) {
  let running = 0;
  let since = 0;
  let total = 0;
  let ran = false;
  const recapture: Recapture = async (e) => {
    if (!shoot) return undefined;
    if (running++ === 0) since = performance.now();
    try {
      const shot = await shoot(e);
      if (shot) {
        ran = true;
        onShot?.();
      }
      return shot;
    } catch (err) {
      ran ||= err instanceof CaptureError;
      throw err;
    } finally {
      if (--running === 0) total += elapsed(since);
    }
  };
  return { recapture, busyMs: () => (ran ? total : undefined) };
}

/** The note when a fresh shot that timed out timed out again, shot alone. */
export const FRESH_ALONE = "; shot again alone on a fresh page and timed out again";

/**
 * One upload's flaky-shot pass (ob 1737): a changed shot is captured `retries` more times as it goes
 * up, and at the end the flaky ones' runs and `report.html` are written into the dir. Without
 * `recapture`, or with 0 retries, nothing is captured again and no report is written.
 */
export function flakePass(opts: {
  dir: string;
  retries: number;
  recapture: Recapture | undefined;
  /** How many re-captures may run at once; default 1. */
  concurrency?: number | undefined;
  /** Told of each re-capture that gave a shot, a retry or a fresh page's. */
  onRecaptured?: () => void;
  warn: (m: string) => void;
}) {
  const { dir, warn } = opts;
  const retries = opts.recapture ? opts.retries : 0;
  const { recapture, busyMs } = timedRecapture(opts.recapture, opts.onRecaptured);
  const rechecked: Rechecked[] = [];
  const skipped: SkippedShot[] = [];
  let measured = 0;
  let reshot = 0;
  // A session shoots up to `concurrency` shots at once, each in its own context, so the upload's
  // workers and one shot's retries share that many re-captures; without a limit, one at a time.
  const { max, slot, alone } = limiter(opts.concurrency ?? 1);
  const again = (e: SnapshotEntry, png: Buffer) => {
    // Once one of a shot's captures fails the shot is skipped, so its other captures do not start.
    let failure: { err: unknown } | undefined;
    return checkFlake(e, png, retries, () =>
      slot(async () => {
        if (failure) throw failure.err;
        try {
          const shot = await recapture(e);
          if (!shot) throw new UsageError("the config has no such route or variant");
          return shot;
        } catch (err) {
          failure ??= { err };
          throw err;
        }
      }),
    );
  };
  return {
    retries,
    /** How many shots `fresh` shot again. */
    reshot: () => reshot,
    /** How long re-captures ran, and how many could at once; undefined when none ran. */
    recaptureTiming: (): RecaptureTiming | undefined => {
      const ms = busyMs();
      return ms === undefined ? undefined : { ms, workers: max };
    },
    /**
     * The shot again on a fresh page (PS-445), for a shot first taken on a pooled preview page that
     * differs from its baseline or has none. It shares the re-captures' slots. A shot that cannot be
     * shot fresh fails the upload: its pooled PNG is never sent in its place. A fresh shot that
     * times out beside the others (a build that changed every story shoots them all fresh at once)
     * is shot once more alone, as `captureInto` does, and only a second timeout fails the upload.
     */
    async fresh(e: SnapshotEntry): Promise<Shoot> {
      const shoot = () => recapture(e);
      const shot = await slot(shoot).catch((err: unknown) => {
        if (!(err instanceof CaptureTimeout)) throw err;
        warn(`retry: ${identity(e)} timed out under load on a fresh page; shot again alone`);
        return alone(shoot).catch((second: unknown) => {
          throw second instanceof CaptureTimeout
            ? new CaptureError(`${second.message}${FRESH_ALONE}`)
            : second;
        });
      });
      if (!shot) throw new UsageError(`${identity(e)}: the config has no such route or variant`);
      reshot++;
      return shot;
    },
    /** A shot was measured against its baseline, changed or not. */
    measured: () => {
      measured++;
    },
    /**
     * Capture a changed shot again. A shot the config no longer names, or a capture that fails,
     * is said and uploaded as it was: it is not called flaky on a run that did not happen.
     */
    async check(e: SnapshotEntry, png: Buffer): Promise<FlakeCheck | undefined> {
      if (retries === 0) return undefined;
      try {
        const flake = await again(e, png);
        rechecked.push({ e, flake });
        return flake;
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        warn(`warning: ${identity(e)}: not captured again (${why}); uploading it as captured`);
        skipped.push({ entry: e, why });
        return undefined;
      }
    },
    /** Save the runs and write the report, in manifest order. A report that fails is said. */
    finish: (manifest: SnapshotEntry[]): Promise<FlakeOutcome> =>
      finishPass(dir, { rechecked, skipped, retries, measured }, manifest, warn),
  };
}

/** The pass's end: save the flaky shots' runs and write the report, in manifest order. A report that fails is said. */
async function finishPass(
  dir: string,
  pass: { rechecked: Rechecked[]; skipped: SkippedShot[]; retries: number; measured: number },
  manifest: SnapshotEntry[],
  warn: (m: string) => void,
): Promise<FlakeOutcome> {
  const { rechecked, skipped, retries, measured } = pass;
  if (retries === 0) return { flaky: [], changed: [], skipped, report: undefined };
  const order = new Map(manifest.map((e, i) => [e, i]));
  const byOrder = (a: SnapshotEntry, b: SnapshotEntry) => (order.get(a) ?? 0) - (order.get(b) ?? 0);
  rechecked.sort((a, b) => byOrder(a.e, b.e));
  skipped.sort((a, b) => byOrder(a.entry, b.entry));
  const changed = rechecked.filter((r) => !r.flake.flaky).map((r) => r.e);
  try {
    const flaky = await saveRuns(dir, rechecked);
    const report = join(dir, "report.html");
    const shots = manifest.length;
    await Bun.write(
      report,
      renderFlakeReport({ flaky, changed, skipped, retries, measured, shots }),
    );
    return { flaky, changed, skipped, report };
  } catch (err) {
    warn(
      `warning: the flake report was not written: ${err instanceof Error ? err.message : String(err)}`,
    );
    const flaky = rechecked
      .filter((r) => r.flake.flaky)
      .map((r) => ({ entry: r.e, record: r.flake.record, files: [] }));
    return { flaky, changed, skipped, report: undefined };
  }
}
