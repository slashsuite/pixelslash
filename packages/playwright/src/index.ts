import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  MASK_COLOR,
  fontSetHash,
  identity,
  METRICS_SUFFIX,
  imageId,
  maskLocators,
  measureIgnore,
  measureMetrics,
  metricsPath,
  metricsText,
  pngPath,
  settleCapture,
  toImageRects,
  unmatchedTally,
  type Fingerprint,
  type Metrics,
  type SnapshotEntry,
  type SnapshotManifest,
} from "@slashsuite/pixelslash-engine/playwright";
import type { Browser, Page } from "playwright";

/** Add as an init script before pausing the page clock, so the settle keeps real frames. */
export { keepNativeRaf, step } from "@slashsuite/pixelslash-engine/playwright";

export type SnapshotOptions = {
  /** Selectors the diff skips. Measured at the shot as boxes in image px; the pixels stay. */
  ignore?: string[];
  /** Selectors painted over in the PNG (MASK_COLOR), so what they show never leaves the machine. */
  redact?: string[];
  /** The variant's name, and the PNG's file name. Default `<width>x<height>-<theme>`. */
  variant?: string;
  tags?: string[];
  /**
   * Write the layout metrics (`docs/metrics.md`) of the `[data-part]` elements next to the PNG, as
   * `pixelslash capture` does with `"metrics": true`. Default false.
   */
  metrics?: boolean;
  /** Default true, as `pixelslash capture` shoots. */
  fullPage?: boolean;
  /** Default `PIXELSLASH_SNAPSHOT_DIR`, else `pixelslash-snapshots` in the working dir. */
  dir?: string;
  /** Bounds the settle (fonts, images, network idle, two frames). Default 8000. */
  timeoutMs?: number;
};

const DEFAULT_DIR = "pixelslash-snapshots";
const DEFAULT_TIMEOUT_MS = 8_000;
/** How long a worker waits for another worker's manifest write before giving up. */
const LOCK_WAIT_MS = 10_000;

/**
 * Browser globals the page callback touches (the tsconfig has no DOM lib). Type-only: the callback
 * is serialized and run in the page, where these are the real globals.
 */
declare const window: {
  devicePixelRatio: number;
  matchMedia(query: string): { matches: boolean };
};
type Size = { width: number; height: number };

/** Hashing the font set reads every font file, so it is done once per worker. */
let fonts: Promise<string> | undefined;

/**
 * Shoot `page` as the shot `name` into the shot dir and add it to the dir's
 * `manifest.json`, which `pixelslash upload` takes as it is. Waits for the page to settle first,
 * shoots with animations disabled and the caret hidden, measures `ignore` in image px (device
 * pixel ratio and full page included) and paints `redact`. Workers share the dir: each write of
 * the manifest is under a lock, and an entry with the same identity is replaced.
 */
export async function snapshot(
  page: Page,
  name: string,
  opts: SnapshotOptions = {},
): Promise<SnapshotEntry> {
  const { browser, viewport } = launched(page);
  await settleCapture(page, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const { theme, scale } = await pageState(page);
  const variant = opts.variant ?? `${viewport.width}x${viewport.height}-${theme}`;

  const fullPage = opts.fullPage ?? true;
  const png = await shoot(page, opts.redact ?? [], fullPage);
  // The PNG's size from its IHDR chunk, without decoding the image.
  const size = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
  const ignoreSelectors = opts.ignore ?? [];
  const boxes = await measureIgnore(
    page,
    ignoreSelectors,
    fullPage,
    unmatched.checked("ignore", ignoreSelectors),
  );
  const ignore = toImageRects(boxes, scale, size);

  const metrics = await readMetrics(page, opts.metrics);
  const dir = opts.dir ?? process.env["PIXELSLASH_SNAPSHOT_DIR"] ?? DEFAULT_DIR;
  const entry: SnapshotEntry = {
    name,
    path: new URL(page.url()).pathname,
    variant: { name: variant, browser: "chromium", viewport, theme },
    tags: opts.tags ?? [],
    diff: {},
    ignore,
    flaky: "review",
    file: `${name}/${variant}.png`,
    ...metricsRef(metrics, `${name}/${variant}`),
    fingerprint: await fingerprintOf(browser),
  };
  // The engine's own check: a name or variant that climbs out of the dir is refused.
  const path = pngPath(dir, entry);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, png);
  await writeMetrics(dir, entry, metrics);
  await locked(dir, () => addEntry(dir, entry));
  return entry;
}

/** The page's layout metrics (`docs/metrics.md`) when the shot asked for them, else null. */
async function readMetrics(page: Page, on: boolean | undefined): Promise<Metrics | null> {
  return on ? await measureMetrics(page) : null;
}

/** The entry's `metrics` path beside the PNG `stem`, when the shot has metrics. */
const metricsRef = (metrics: Metrics | null, stem: string) =>
  metrics ? { metrics: `${stem}${METRICS_SUFFIX}` } : {};

/** Write the metrics file the entry names, when the shot has one. */
async function writeMetrics(dir: string, entry: SnapshotEntry, metrics: Metrics | null) {
  if (metrics && entry.metrics)
    await writeFile(metricsPath(dir, entry.metrics), metricsText(metrics));
}

/** The theme the page reports for `prefers-color-scheme`, and its device pixel ratio. */
async function pageState(page: Page): Promise<{ theme: "light" | "dark"; scale: number }> {
  const { dark, scale } = await page.evaluate(() => ({
    dark: window.matchMedia("(prefers-color-scheme: dark)").matches,
    scale: window.devicePixelRatio,
  }));
  return { theme: dark ? "dark" : "light", scale };
}

/** What a baseline must share with a shot to be compared: the image, the browser and the fonts. */
async function fingerprintOf(browser: Browser): Promise<Fingerprint> {
  fonts ??= fontSetHash();
  return {
    image: imageId(process.env),
    browser: `chromium ${browser.version()}`,
    fonts: await fonts,
  };
}

/**
 * The selectors that matched nothing (PS-241). Playwright runs each worker as its own process, so
 * the tally is per worker: each one prints its summary as it exits.
 */
const unmatched = unmatchedTally((message) => process.stderr.write(`${message}\n`));
process.once("exit", () => unmatched.flush());

/** The manifest names one browser, chromium, and a variant needs the viewport it was shot at. */
function launched(page: Page): { browser: Browser; viewport: Size } {
  const browser = page.context().browser();
  if (browser?.browserType().name() !== "chromium")
    throw new Error("pixelslash: snapshot needs a launched chromium; the manifest takes no other");
  const viewport = page.viewportSize();
  if (!viewport) throw new Error("pixelslash: snapshot needs a fixed viewport, not viewport: null");
  return { browser, viewport };
}

/** The shot, with animations off, the caret hidden and every `redact` match painted over. */
async function shoot(page: Page, selectors: string[], fullPage: boolean) {
  const mask = await maskLocators(page, selectors, unmatched.checked("redact", selectors));
  return page.screenshot({
    fullPage,
    animations: "disabled",
    caret: "hide",
    mask,
    maskColor: MASK_COLOR,
  });
}

/** Run `work` holding the dir's manifest lock: a directory, since `mkdir` is atomic. */
async function locked<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const lock = join(dir, ".manifest.lock");
  const until = Date.now() + LOCK_WAIT_MS;
  // Try every 10 ms until the lock is ours or the wait runs out.
  const take = async (): Promise<void> => {
    try {
      await mkdir(lock);
    } catch (e) {
      if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) throw e;
      if (Date.now() > until)
        throw new Error(`pixelslash: ${lock} is still held; remove it if no test run is going`, {
          cause: e,
        });
      await sleep(10);
      return take();
    }
  };
  await take();
  try {
    return await work();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** A variant's fields `identity` reads: the browser, the theme and the viewport's size. */
function isOwnVariant(v: unknown): boolean {
  if (!isObject(v) || !isObject(v["viewport"])) return false;
  return (
    typeof v["viewport"]["width"] === "number" &&
    typeof v["viewport"]["height"] === "number" &&
    typeof v["browser"] === "string" &&
    typeof v["theme"] === "string"
  );
}

/** An entry as this helper writes one: the fields `identity` and the file name are read from. */
function isOwnEntry(v: unknown): v is SnapshotEntry {
  return (
    isObject(v) &&
    typeof v["name"] === "string" &&
    typeof v["file"] === "string" &&
    ["string", "undefined"].includes(typeof v["platform"]) &&
    ["string", "undefined"].includes(typeof v["device"]) &&
    isOwnVariant(v["variant"])
  );
}

/** The manifest an earlier shot of this run wrote, read back; a file not of that shape is refused. */
function readOwnManifest(path: string, text: string): SnapshotManifest {
  const parsed: unknown = JSON.parse(text);
  const snapshots: unknown = isObject(parsed) ? parsed["snapshots"] : undefined;
  if (!Array.isArray(snapshots) || !snapshots.every(isOwnEntry))
    throw new Error(`pixelslash: ${path} is not a manifest this helper wrote; clear its dir`);
  return { version: 1, snapshots };
}

/** Add `entry` to the dir's manifest, replacing one with its identity; sorted, so reruns match. */
async function addEntry(dir: string, entry: SnapshotEntry): Promise<void> {
  const path = join(dir, "manifest.json");
  const text = await readFile(path, "utf8").catch((e: unknown) => {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return undefined;
    throw e;
  });
  const manifest: SnapshotManifest =
    text !== undefined ? readOwnManifest(path, text) : { version: 1, snapshots: [] };
  const id = identity(entry);
  const clash = manifest.snapshots.find((e) => identity(e) === id && e.file !== entry.file);
  if (clash)
    throw new Error(
      `pixelslash: ${entry.file} and ${clash.file} are the same shot (${id}); name them apart, or clear ${dir}`,
    );
  const snapshots = [...manifest.snapshots.filter((e) => identity(e) !== id), entry].toSorted(
    (a, b) => identity(a).localeCompare(identity(b)),
  );
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ version: 1, snapshots }, null, 2)}\n`);
  await rename(tmp, path);
}
