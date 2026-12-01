import { resolve } from "node:path";
import {
  IMAGE_BROWSERS,
  UsageError,
  isBrowserName,
  parseConcurrency,
  parseDiffOption,
  type BrowserName,
  type CompareOptions,
  type DiffOptions,
  type IgnoreRect,
} from "@slashsuite/pixelslash-engine";
import { ESCALATE } from "./failure.ts";

export const USAGE =
  "pixelslash (--live URL --local URL | --live-png PATH --local-png PATH | --live-png-dir DIR --local-png-dir DIR) [--ds DIR | --file FILE_KEY] [--routes FILE] [--token-path PATH] [--out DIR] [--width PX] [--browser chromium|firefox|webkit] [--label TEXT] [--threshold 0..1] [--min-changed-pixels N] [--min-changed-ratio 0..1] [--merge-distance PX] [--min-region-area PX] [--noise-amplitude 0..1] [--max-shift 0..1] [--ignore x,y,w,h]...\nURL origins may omit --ds and --file, including --routes. PNG route dirs still need --ds or --file.\n" +
  ESCALATE;
const DEFAULT_WIDTH = 1280;

export type Cli = CompareOptions & {
  routesFile: string | undefined;
  file: string | undefined;
  tokenPath: string | undefined;
};

/** `--flag value` pairs, in order; which flags are allowed is the caller's call. */
function readFlags(argv: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const a = argv[i] ?? "";
    if (!a.startsWith("--")) throw new UsageError(`unexpected argument: ${a}`);
    const key = a.slice(2);
    const val = argv[i + 1];
    if (!val || val.startsWith("--")) throw new UsageError(`missing value for --${key}`);
    flags.set(key, val);
  }
  return flags;
}

/** `--flag value` pairs for exactly the flags in `keys`. */
export function readFlagPairs<K extends string>(
  argv: string[],
  keys: readonly K[],
): Partial<Record<K, string>> {
  const flags: Partial<Record<K, string>> = {};
  for (const [name, val] of readFlags(argv)) {
    const key = keys.find((k) => k === name);
    if (!key) throw new UsageError(`unexpected argument: --${name}`);
    flags[key] = val;
  }
  return flags;
}

/** `--ignore x,y,w,h` may repeat, which a flag map cannot hold: pull the pairs out first. */
function takeIgnore(argv: string[]): { rects: IgnoreRect[]; rest: string[] } {
  const rects: IgnoreRect[] = [];
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] !== "--ignore") {
      rest.push(argv[i] ?? "");
      if (i + 1 < argv.length) rest.push(argv[i + 1] ?? "");
      continue;
    }
    rects.push(parseIgnore(argv[i + 1]));
  }
  return { rects, rest };
}

const WHOLE = /^\d+$/;
/** The smallest legal value for x, y, width, height. */
const FLOOR = [0, 0, 1, 1];

const inRange = (value: number, i: number) =>
  Number.isSafeInteger(value) && value >= (FLOOR[i] ?? 0);

/** `x,y,w,h` as whole numbers, or null when any part is missing or out of range. */
function parseRect(parts: string[]): IgnoreRect | null {
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (WHOLE.test(p) ? Number(p) : Number.NaN));
  if (!nums.every(inRange)) return null;
  const [x = Number.NaN, y = Number.NaN, width = Number.NaN, height = Number.NaN] = nums;
  return { x, y, width, height };
}

/** `x,y,w,h` in image px: x and y are 0 or more, width and height at least 1. */
function parseIgnore(raw: string | undefined): IgnoreRect {
  if (!raw || raw.startsWith("--")) throw new UsageError("missing value for --ignore");
  const rect = parseRect(raw.split(",").map((p) => p.trim()));
  if (rect) return rect;
  throw new UsageError(
    `--ignore must be x,y,w,h in pixels: whole numbers, width and height at least 1 (got "${raw}")`,
  );
}

function count(flags: Map<string, string>, a: string, b: string): number {
  return Number(flags.has(a)) + Number(flags.has(b));
}

type Mode = "url" | "png" | "png-dir";

function inputMode(flags: Map<string, string>): Mode {
  const urls = count(flags, "live", "local");
  const pngs = count(flags, "live-png", "local-png");
  const pngDirs = count(flags, "live-png-dir", "local-png-dir");
  const routes = flags.has("routes");
  if (pngDirs > 0 && !routes)
    throw new UsageError("--live-png-dir / --local-png-dir need --routes FILE");
  // How many of each input pair were given: exactly one pair, both halves.
  const shape = `${urls}${pngs}${pngDirs}`;
  if (shape === "200") return "url";
  if (shape === "020" && !routes) return "png";
  if (shape === "002" && routes) return "png-dir";
  throw new UsageError(
    "need --live URL --local URL or --live-png PATH --local-png PATH or --live-png-dir DIR --local-png-dir DIR --routes FILE",
  );
}

function parseWidth(raw: string | undefined): number {
  const width = raw === undefined ? DEFAULT_WIDTH : Number(raw);
  if (!Number.isInteger(width) || width <= 0)
    throw new UsageError("--width must be a positive integer");
  return width;
}

const DIFF_FLAGS = {
  threshold: "threshold",
  "min-changed-pixels": "minChangedPixels",
  "min-changed-ratio": "minChangedRatio",
  "merge-distance": "mergeDistance",
  "min-region-area": "minRegionArea",
  "noise-amplitude": "noiseAmplitude",
  "max-shift": "maxShift",
} as const;

/** `--threshold` and friends, validated like the config's `diff` keys; unset flags are left out. */
function parseDiff(flags: Map<string, string>): DiffOptions {
  const diff: DiffOptions = {};
  for (const [flag, key] of Object.entries(DIFF_FLAGS)) {
    const raw = flags.get(flag);
    if (raw === undefined) continue;
    diff[key] = parseDiffOption(key, Number(raw), `--${flag}`, (where, what) => {
      throw new UsageError(`${where} ${what}`);
    });
  }
  return diff;
}

function resolved(flags: Map<string, string>, key: string): string | undefined {
  const raw = flags.get(key);
  return raw ? resolve(raw) : undefined;
}

/** `--browser` names the engine a `--live`/`--local` pair is shot in; PNG inputs are not captured, so it has nothing to say there. */
function parseBrowser(raw: string | undefined, mode: Mode): { browser?: BrowserName } {
  if (raw === undefined) return {};
  if (!isBrowserName(raw))
    throw new UsageError(`--browser must be one of ${IMAGE_BROWSERS.join(", ")} (got "${raw}")`);
  if (mode !== "url") throw new UsageError("--browser applies to --live / --local, not PNG inputs");
  return { browser: raw };
}

export function parseArgs(argv: string[]): Cli {
  const { rects: ignore, rest } = takeIgnore(argv);
  const flags = readFlags(rest);
  const mode = inputMode(flags);
  if (ignore.length > 0 && (mode === "png-dir" || flags.has("routes")))
    throw new UsageError("--ignore applies to a single pair, not --routes");
  const hasDs = flags.has("ds");
  const hasFile = flags.has("file");
  if (hasDs && hasFile) throw new UsageError("need --ds DIR or --file FILE_KEY, not both");
  if (!hasDs && !hasFile && mode === "png-dir")
    throw new UsageError("need --ds DIR or --file FILE_KEY");
  const width = parseWidth(flags.get("width"));
  return {
    live: flags.get("live"),
    local: flags.get("local"),
    livePng: resolved(flags, "live-png"),
    localPng: resolved(flags, "local-png"),
    livePngDir: resolved(flags, "live-png-dir"),
    localPngDir: resolved(flags, "local-png-dir"),
    routes: undefined,
    routesFile: resolved(flags, "routes"),
    ds: resolved(flags, "ds"),
    file: flags.get("file"),
    tokenPath: resolved(flags, "token-path"),
    out: resolve(flags.get("out") ?? ".pixelslash"),
    width,
    ...parseBrowser(flags.get("browser"), mode),
    label: flags.get("label"),
    diff: parseDiff(flags),
    ignore,
  };
}

/** `--pr N`: a positive integer; unset stays unset. */
export function prNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new UsageError("--pr must be a positive integer");
  return n;
}

/** `--flake-retries N`: a non-negative integer; unset stays unset, so the config decides. */
export function flakeRetries(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n))
    throw new UsageError("--flake-retries must be a non-negative integer");
  return n;
}

/**
 * `--concurrency N`: how many shots run at once, checked like the config's `concurrency` (a whole
 * number from 1 to 32). Unset stays unset, so the config and then the default decide.
 */
export function concurrencyFlag(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const fail = (what: string): never => {
    throw new UsageError(`--concurrency ${what} (got "${raw}")`);
  };
  // Number() takes "2.0", "0x2" and " 2"; the config's key is a number, the flag is digits.
  if (!WHOLE.test(raw)) return fail("must be a whole number");
  return parseConcurrency(Number(raw), (_key, what) => fail(what));
}

/** The config with the flag's `concurrency` over its own: flag, then config, then the default. */
export function withConcurrency<C extends { concurrency?: number | undefined }>(
  config: C,
  concurrency: number | undefined,
): C {
  return concurrency === undefined ? config : { ...config, concurrency };
}

/** `--json` is a switch, not a `--flag value` pair: take it out before the pairs are read. */
export function takeJson(argv: string[]): { json: boolean; rest: string[] } {
  const rest = argv.filter((a) => a !== "--json");
  return { json: rest.length !== argv.length, rest };
}

/** `--only NAME` may repeat, which a flag map cannot hold: pull the pairs out first. */
export function takeOnly(argv: string[]): { only: string[] | undefined; rest: string[] } {
  const only: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a !== "--only") {
      rest.push(a);
      continue;
    }
    const name = argv[++i];
    if (!name || name.startsWith("--")) throw new UsageError("missing value for --only");
    only.push(name);
  }
  return { only: only.length > 0 ? only : undefined, rest };
}
