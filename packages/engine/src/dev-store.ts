import { mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Region } from "./regions.ts";
import { inOrder } from "./in-order.ts";

/**
 * `pixelslash dev`'s iterations and pins (ob 1740), in the worktree's `.pixelslash/dev/`. Each run
 * is a numbered dir holding its shots, the compare against its comparison point and `result.json`.
 * The files are the truth: a restart, a second process and the live page all read them back.
 */

export const DEV_DIR = join(".pixelslash", "dev");

/** Pruned past this, oldest first; pins and the latest iteration are kept whatever the size. */
export const DEFAULT_MAX_BYTES = 200 * 1024 * 1024;

export type DevStore = { root: string };

export type DevShot = {
  name: string;
  shot: string;
  status: "changed" | "unchanged" | "new" | "removed";
  changedPixels: number;
  regions: Region[];
  /** The variant it was shot in, and its pixel size (ob 1741); absent on iterations from before. */
  variant?: string | undefined;
  size?: { width: number; height: number } | undefined;
  /** Absolute paths: this run's shot, the one it was compared with, and the diff when it changed. */
  files: {
    shot?: string | undefined;
    against?: string | undefined;
    diff?: string | undefined;
    report?: string | undefined;
  };
};

export type JudgeNote = { name: string; shot: string; component: string; reason: string };

/** The design-system judge's verdict on an iteration: run, skipped (no judge) or failed. */
export type DevJudge =
  | { status: "done"; notes: JudgeNote[] }
  | { status: "skipped"; reason: string; notes: [] }
  | { status: "failed"; reason: string; notes: [] };

/** One thing the judge says differs from the spec or reference, boxed on the shot in its pixels. */
export type Difference = {
  /** 1-based, the number on its box. */
  n: number;
  name: string;
  shot: string;
  /** The reference it was told about (a path or Figma URL); null when it had the spec alone. */
  ref: string | null;
  area: { x: number; y: number; width: number; height: number };
  what: string;
};

/**
 * The judge's account of how the shots differ from the feature's spec and references (ob 1741).
 * A list of descriptions, never a verdict or a score.
 */
export type DevDifferences =
  | { status: "done"; items: Difference[] }
  | { status: "skipped"; reason: string; items: [] }
  | { status: "failed"; reason: string; items: [] };

/** What a run was compared with: the previous run, a pinned one, main's baselines, or nothing yet. */
export type DevAgainst = { kind: "previous" | "pin" | "main" | "none"; iteration: string | null };

export type DevIteration = {
  id: string;
  target: string;
  at: string;
  against: DevAgainst;
  /** Why the comparison is not the one asked for (e.g. `--against main` without credentials). */
  note: string | null;
  counts: { changed: number; unchanged: number; new: number; removed: number };
  regions: number;
  changedPixels: number;
  /** `settleMs` is the page's own load and settle; `oursMs` is everything else in the run. */
  timings: { oursMs: number; settleMs: number; totalMs: number };
  dir: string;
  /** The compare's `index.html`. */
  report: string;
  shots: DevShot[];
  judge: DevJudge | null;
  /** Set when `--judge` ran on a target with a spec or refs (ob 1741). */
  differences?: DevDifferences | null | undefined;
  /** Absent on a finished run; the error's message on a run that threw (PS-395). */
  error?: string | undefined;
};

export function devStore(worktree: string): DevStore {
  return { root: join(worktree, DEV_DIR) };
}

const iterationsDir = (store: DevStore) => join(store.root, "iterations");
export const iterationDir = (store: DevStore, id: string) => join(iterationsDir(store), id);
const pinsFile = (store: DevStore) => join(store.root, "pins.json");
const ID = /^\d{6}$/;

/** Every iteration id, oldest first. */
export async function listIterations(store: DevStore): Promise<string[]> {
  try {
    return (await readdir(iterationsDir(store))).filter((n) => ID.test(n)).toSorted();
  } catch {
    return [];
  }
}

/** The next iteration's id and its (new, empty) dir. */
export async function newIteration(store: DevStore): Promise<{ id: string; dir: string }> {
  const ids = await listIterations(store);
  const id = String(Number(ids.at(-1) ?? "0") + 1).padStart(6, "0");
  const dir = iterationDir(store, id);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  return { id, dir };
}

/**
 * Written to a temp file and renamed over, so a reader (the live page, a second `dev`, a test
 * polling for the first result) sees the whole file or none of it. `Bun.write` truncates and then
 * writes in place, and a reader that lands between the two parses an empty file.
 */
async function writeJson(file: string, value: unknown): Promise<void> {
  const temp = `${file}.${process.pid}.tmp`;
  await Bun.write(temp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(temp, file);
}

export async function saveIteration(it: DevIteration): Promise<void> {
  await writeJson(join(it.dir, "result.json"), it);
}

/** An iteration's result, or undefined when it has none (still running, or pruned). */
export async function readIteration(
  store: DevStore,
  id: string,
): Promise<DevIteration | undefined> {
  const file = Bun.file(join(iterationDir(store, id), "result.json"));
  if (!(await file.exists())) return undefined;
  const value: unknown = await file.json();
  return isIteration(value) ? value : undefined;
}

function isIteration(v: unknown): v is DevIteration {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof Reflect.get(v, "id") === "string" &&
    typeof Reflect.get(v, "target") === "string" &&
    Array.isArray(Reflect.get(v, "shots"))
  );
}

/** The newest finished iteration (a failed run is not one), of `target` when one is named. */
export async function latestIteration(
  store: DevStore,
  target?: string,
): Promise<DevIteration | undefined> {
  let found: DevIteration | undefined;
  await inOrder((await listIterations(store)).toReversed(), async (id) => {
    const it = await readIteration(store, id);
    if (!it || it.error !== undefined || (target !== undefined && it.target !== target))
      return true;
    found = it;
    return false;
  });
  return found;
}

export async function readPins(store: DevStore): Promise<string[]> {
  const file = Bun.file(pinsFile(store));
  if (!(await file.exists())) return [];
  const value: unknown = await file.json();
  const pins: unknown = typeof value === "object" && value ? Reflect.get(value, "pins") : [];
  return Array.isArray(pins) ? pins.filter((p): p is string => typeof p === "string") : [];
}

async function writePins(store: DevStore, pins: string[]): Promise<void> {
  await mkdir(store.root, { recursive: true });
  await writeJson(pinsFile(store), { pins });
}

export type PinsLockOptions = {
  /** How long to wait for a held lock before giving up. */
  waitMs?: number;
  /** A lock file older than this is its dead holder's: it is removed and taken. */
  staleMs?: number;
  /** The pause between tries. */
  stepMs?: number;
};

/**
 * Run `fn` holding `pins.json.lock` (PS-395), so two pin updates, in one process or two, cannot
 * both read the old list and lose one. The lock is an exclusive create, removed in a `finally`.
 * The stale takeover is remove then create, so in a rare race one process can remove another's
 * just-taken lock: accepted for a local dev tool with a 10 s stale limit.
 */
export async function withPinsLock<T>(
  store: DevStore,
  fn: () => Promise<T>,
  opts: PinsLockOptions = {},
): Promise<T> {
  await mkdir(store.root, { recursive: true });
  const lock = `${pinsFile(store)}.lock`;
  await takePinsLock(lock, opts);
  try {
    return await fn();
  } finally {
    await rm(lock, { force: true });
  }
}

async function takePinsLock(
  lock: string,
  { waitMs = 5000, staleMs = 10_000, stepMs = 20 }: PinsLockOptions,
): Promise<void> {
  const deadline = Date.now() + waitMs;
  // Try to create the lock; a stale one is removed and tried again at once, a live one waited on.
  const take = async (): Promise<void> => {
    try {
      await (await open(lock, "wx")).close();
      return;
    } catch (e) {
      if (!(e instanceof Error) || Reflect.get(e, "code") !== "EEXIST") throw e;
    }
    const age = await stat(lock).then(
      (s) => Date.now() - s.mtimeMs,
      () => 0,
    );
    if (age > staleMs) {
      await rm(lock, { force: true });
      return take();
    }
    if (Date.now() >= deadline)
      throw new Error(
        `pins.json is locked by another pixelslash; remove ${lock} if none is running`,
      );
    await Bun.sleep(stepMs);
    return take();
  };
  return take();
}

/** Pin `id` (default: the latest iteration) as the comparison point; returns the pinned id. */
export async function pinIteration(store: DevStore, id?: string): Promise<string | undefined> {
  const chosen = id ?? (await latestIteration(store))?.id;
  const found = chosen ? await readIteration(store, chosen) : undefined;
  if (!chosen || !found || found.error !== undefined) return undefined;
  return withPinsLock(store, async () => {
    const pins = (await readPins(store)).filter((p) => p !== chosen);
    await writePins(store, [...pins, chosen]);
    return chosen;
  });
}

/** Unpin `id` (default: the newest pin); returns the unpinned id, undefined when nothing was. */
export async function unpinIteration(store: DevStore, id?: string): Promise<string | undefined> {
  return withPinsLock(store, async () => {
    const pins = await readPins(store);
    const chosen = id ?? pins.at(-1);
    if (!chosen || !pins.includes(chosen)) return undefined;
    await writePins(
      store,
      pins.filter((p) => p !== chosen),
    );
    return chosen;
  });
}

/**
 * What the next run of `target` is compared with: the newest pin of that target, else the newest
 * iteration of it, else nothing (the first run).
 */
export async function comparisonPoint(store: DevStore, target: string): Promise<DevAgainst> {
  let pinned: string | undefined;
  await inOrder((await readPins(store)).toReversed(), async (id) => {
    if ((await readIteration(store, id))?.target !== target) return true;
    pinned = id;
    return false;
  });
  if (pinned !== undefined) return { kind: "pin", iteration: pinned };
  const previous = await latestIteration(store, target);
  return previous
    ? { kind: "previous", iteration: previous.id }
    : { kind: "none", iteration: null };
}

async function sizeOf(dir: string): Promise<number> {
  let total = 0;
  await inOrder(await readdir(dir, { recursive: true, withFileTypes: true }), async (entry) => {
    if (entry.isFile()) total += (await stat(join(entry.parentPath, entry.name))).size;
    return true;
  });
  return total;
}

/**
 * Remove the oldest iterations until the store is under `maxBytes`. A pinned iteration, the newest
 * one and what the newest was compared with are never removed, so the live page keeps its shots.
 * Returns the removed ids.
 */
export async function pruneIterations(store: DevStore, maxBytes: number): Promise<string[]> {
  const ids = await listIterations(store);
  const newest = await latestIteration(store);
  const keep = new Set([...(await readPins(store)), ids.at(-1), newest?.against.iteration]);
  const sizes = new Map<string, number>();
  await inOrder(ids, async (id) => {
    sizes.set(id, await sizeOf(iterationDir(store, id)));
    return true;
  });
  let total = [...sizes.values()].reduce((a, b) => a + b, 0);
  const removed: string[] = [];
  await inOrder(ids, async (id) => {
    if (total <= maxBytes) return false;
    if (keep.has(id)) return true;
    await rm(iterationDir(store, id), { recursive: true, force: true });
    total -= sizes.get(id) ?? 0;
    removed.push(id);
    return true;
  });
  return removed;
}
