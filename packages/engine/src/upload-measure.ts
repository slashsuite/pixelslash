import { baselinePng } from "./baselines-client.ts";
import {
  type BaselinePick,
  type CiResult,
  type PickedShot,
  allSame,
  measureShotWith,
  withoutSame,
} from "./ci-diff.ts";
import type { ChangeNoter } from "./change-note.ts";
import { pooledMeasure } from "./diff-pool.ts";
import { identity } from "./manifest.ts";
import type { SnapshotEntry } from "./snapshot.ts";
import { elapsed, type ShotTiming } from "./timings.ts";
import type { Client } from "./upload-client.ts";
import { sha256Of } from "./upload-form.ts";
import { inOrder } from "./in-order.ts";

/** `measureShot` in the run's diff pool. */
const measurePooled = measureShotWith(pooledMeasure);

/** One shot's measure in an upload: against its baselines, by bytes or by diff, and the judge's note on a change. */

/**
 * Whether `png` is byte for byte every shot the server named for it (PS-445): by the hash it sent,
 * else by the baseline's bytes, fetched once into `mains`. False when it named none.
 */
export async function sameAsBaselines(
  client: Client,
  pick: BaselinePick | undefined,
  png: Buffer,
  mains: Map<string, Buffer>,
): Promise<boolean> {
  const named = [pick?.baseline, pick?.accepted].filter((p): p is PickedShot => p != null);
  if (named.length === 0) return false;
  const hash = sha256Of(png);
  return inOrder(named, async (p) => {
    // A hash the server sent settles it either way; only a shot without one is fetched.
    if (typeof p.sha256 === "string") return p.sha256 === hash;
    const main = mains.get(p.id) ?? (await baselinePng(client, p));
    mains.set(p.id, main);
    return main.equals(png);
  });
}

/**
 * One PNG of a shot measured against its pick. A baseline with this PNG's own bytes is unchanged:
 * it is not fetched or diffed. A CI project sends a result and its mask for every baseline, so it
 * measures them all, unless the server settles the shot by hash (`settles`) and every shot it named
 * is this PNG: then nothing is measured or sent. `counted` says the shot was measured, changed or not.
 */
export async function measurePng(
  client: Client,
  shot: {
    e: SnapshotEntry;
    png: Buffer;
    pick: BaselinePick | undefined;
    ci: boolean;
    settles: boolean;
    measuring: boolean;
    mains: Map<string, Buffer>;
  },
  timing: ShotTiming,
) {
  const { e, png, pick, ci, settles, measuring, mains } = shot;
  const hash = sha256Of(png);
  const todo = pick && toMeasure(pick, hash, { ci, settles });
  const results =
    todo && measuring ? await measureTimed(client, { e, png, pick: todo, mains }, timing) : [];
  const counted = results.length > 0 || (measuring && todo !== pick);
  // A result against main's shot for a masked match is not the shot's verdict.
  const changed = results.find((r) => r.status === "changed" && r.against !== "main");
  return { hash, results, changed, counted };
}

/** What of the pick is left to measure: nothing in a `ci` project once the server settles the shot itself. */
function toMeasure(
  pick: BaselinePick,
  hash: string,
  { ci, settles }: { ci: boolean; settles: boolean },
): BaselinePick | undefined {
  if (!ci) return withoutSame(pick, hash);
  return settles && allSame(pick, hash) ? undefined : pick;
}

/** The judge's sentence for a changed shot; a model that fails is said and the shot goes without. */
export async function changeNote(
  describe: ChangeNoter | undefined,
  shot: {
    e: SnapshotEntry;
    file: string;
    changed: CiResult | undefined;
    mains: Map<string, Buffer>;
  },
  warn: (m: string) => void,
  timing: ShotTiming,
): Promise<string | null> {
  const { e, file, changed, mains } = shot;
  const main = changed && mains.get(changed.baselineId);
  if (!describe || !changed || !main) return null;
  const started = performance.now();
  try {
    return await describe({ file, main, diff: changed.diffResult });
  } catch (err) {
    warn(`judge: ${identity(e)}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  } finally {
    timing.judgeMs = elapsed(started);
  }
}

/**
 * `measureShot` with its diff time on `timing`, less the baseline downloads inside it (those are
 * the `fetch baseline` requests). `mains` keeps the baselines for the judge.
 */
async function measureTimed(
  client: Client,
  shot: {
    e: SnapshotEntry;
    png: Buffer;
    pick: BaselinePick;
    mains: Map<string, Buffer>;
  },
  timing: ShotTiming,
): Promise<CiResult[]> {
  const { e, png, pick, mains } = shot;
  let fetching = 0;
  const fetchMain = async (p: PickedShot) => {
    const held = mains.get(p.id);
    if (held) return held;
    const started = performance.now();
    const bytes = await baselinePng(client, p);
    fetching += elapsed(started);
    mains.set(p.id, bytes);
    return bytes;
  };
  const started = performance.now();
  const results = await measurePooled(e, png, pick, fetchMain);
  timing.diffMs = Math.max(0, elapsed(started) - fetching);
  return results;
}
