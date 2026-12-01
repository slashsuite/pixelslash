import { join } from "node:path";
import { IMAGE_BROWSERS, isBrowserName } from "./config.ts";
import { type FlakyPolicy, parseFlaky } from "./config-flake.ts";
import { type MaskRect, parseArea } from "./config-areas.ts";
import { parseA11yEntry } from "./a11y-entry.ts";
import { METRICS_SUFFIX } from "./metrics-entry.ts";
import { readMetricsFile } from "./metrics-file.ts";
import { parseCompositionEntry } from "./composition-entry.ts";
import { parseDiffOptions } from "./diff-options.ts";
import {
  DEVICE_LABEL,
  PLATFORMS,
  type NativeFields,
  isNativePlatform,
  isPlatform,
} from "./native.ts";
import { UsageError } from "./errors.ts";
import { identity, pngPath } from "./snapshot-paths.ts";
import type { SnapshotEntry, SnapshotManifest } from "./snapshot.ts";
import { isObj } from "./upload-client.ts";
import { inOrder } from "./in-order.ts";

export { identity, pngPath };

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function bad(where: string, what: string): never {
  throw new UsageError(`manifest: ${where} ${what}`);
}

function str(v: unknown, where: string): string {
  if (typeof v !== "string" || v === "") bad(where, "must be a non-empty string");
  return v;
}

function posInt(v: unknown, where: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0)
    bad(where, "must be a positive integer");
  return v;
}

/** A fingerprint field a web shot does not have (PS-293); present only when the manifest holds one. */
function optionalStr(
  v: Record<string, unknown>,
  key: string,
  where: string,
): Record<string, string> {
  return v[key] === undefined ? {} : { [key]: str(v[key], `${where}.${key}`) };
}

/** Ignore rects in image px; a manifest from before ignore areas has none. */
function ignoreRects(v: unknown, where: string): MaskRect[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) bad(where, "must be an array of { x, y, width, height }");
  return v.map((r, i) => {
    const at = `${where}[${i}]`;
    // A selector is a valid area but not a rect, so a string reads like any other non-object.
    const rect = isObj(r) ? parseArea(r, at, bad) : "";
    if (typeof rect === "string") bad(at, "must be an object");
    return rect;
  });
}

/** A manifest entry's flaky policy; one written before the field existed is `"review"`. */
function policy(v: unknown, where: string): FlakyPolicy {
  return parseFlaky(v, where, bad) ?? "review";
}

/** A scanned shot's accessibility violations; an entry that was not scanned (or an older manifest) has no field. */
function a11yOf(v: unknown, where: string): Pick<SnapshotEntry, "a11y"> {
  const a11y = parseA11yEntry(v, where, bad);
  return a11y ? { a11y } : {};
}

/** An entry's layout metrics file (PS-294): a path beside its PNG; an entry without one has no field. */
function metricsOf(v: unknown, where: string): Pick<SnapshotEntry, "metrics"> {
  if (v === undefined) return {};
  if (typeof v !== "string" || !v.endsWith(METRICS_SUFFIX))
    bad(where, `must be a path ending ${METRICS_SUFFIX}`);
  return { metrics: v };
}

/** A composition-only project's findings; an entry without them (any other project, an older manifest) has no field. */
function compositionOf(v: unknown, where: string): Pick<SnapshotEntry, "composition"> {
  const composition = parseCompositionEntry(v, where, bad);
  return composition ? { composition } : {};
}

/**
 * A native entry's platform, device and scale (PS-293). An entry without `platform`, or with
 * `"web"`, is a web one and carries neither of the others: that is every manifest from before.
 */
function nativeOf(v: Record<string, unknown>, where: string): NativeFields {
  const { platform, device, scale } = v;
  if (platform !== undefined && !isPlatform(platform))
    bad(`${where}.platform`, `must be one of ${PLATFORMS.join(", ")}`);
  if (!isNativePlatform(platform)) {
    if (device !== undefined || scale !== undefined)
      bad(`${where}.device`, "and scale are for android or ios entries only");
    return {};
  }
  if (typeof scale !== "number" || !Number.isFinite(scale) || scale <= 0)
    bad(`${where}.scale`, "must be a positive number");
  const label = str(device, `${where}.device`);
  if (!DEVICE_LABEL.test(label)) bad(`${where}.device`, "is not a device label the server accepts");
  return { platform, device: label, scale };
}

function entry(v: unknown, i: number): SnapshotEntry {
  const where = `snapshots[${i}]`;
  if (!isObj(v)) bad(where, "must be an object");
  const { variant, fingerprint, tags } = v;
  if (!isObj(variant) || !isObj(variant.viewport)) bad(`${where}.variant`, "must be an object");
  if (!isObj(fingerprint)) bad(`${where}.fingerprint`, "must be an object");
  if (!Array.isArray(tags)) bad(`${where}.tags`, "must be an array of strings");
  if (variant.theme !== "light" && variant.theme !== "dark")
    bad(`${where}.variant.theme`, 'must be "light" or "dark"');
  const { browser } = variant;
  if (!isBrowserName(browser))
    bad(`${where}.variant.browser`, `must be one of ${IMAGE_BROWSERS.join(", ")}`);
  return {
    name: str(v.name, `${where}.name`),
    path: str(v.path, `${where}.path`),
    variant: {
      name: str(variant.name, `${where}.variant.name`),
      browser,
      viewport: {
        width: posInt(variant.viewport.width, `${where}.variant.viewport.width`),
        height: posInt(variant.viewport.height, `${where}.variant.viewport.height`),
      },
      theme: variant.theme,
    },
    tags: tags.map((t, j) => str(t, `${where}.tags[${j}]`)),
    diff: v.diff === undefined ? {} : parseDiffOptions(v.diff, `${where}.diff`, bad),
    ignore: ignoreRects(v.ignore, `${where}.ignore`),
    flaky: policy(v.flaky, `${where}.flaky`),
    file: str(v.file, `${where}.file`),
    fingerprint: {
      image: str(fingerprint.image, `${where}.fingerprint.image`),
      browser: str(fingerprint.browser, `${where}.fingerprint.browser`),
      fonts: str(fingerprint.fonts, `${where}.fingerprint.fonts`),
      ...optionalStr(fingerprint, "platform", `${where}.fingerprint`),
      ...optionalStr(fingerprint, "device", `${where}.fingerprint`),
      ...optionalStr(fingerprint, "scale", `${where}.fingerprint`),
    },
    ...nativeOf(v, where),
    ...compositionOf(v.composition, `${where}.composition`),
    ...a11yOf(v.a11y, `${where}.a11y`),
    ...metricsOf(v.metrics, `${where}.metrics`),
  };
}

function parseManifest(raw: unknown): SnapshotManifest {
  if (!isObj(raw) || raw.version !== 1) bad("version", "must be 1");
  if (!Array.isArray(raw.snapshots)) bad("snapshots", "must be an array");
  const snapshots = raw.snapshots.map(entry);
  const seen = new Set<string>();
  for (const e of snapshots) {
    const id = identity(e);
    if (seen.has(id)) bad("snapshots", `has two entries for ${id}`);
    seen.add(id);
  }
  return { version: 1, snapshots };
}

export async function checkPng(dir: string, e: SnapshotEntry): Promise<void> {
  const png = Bun.file(pngPath(dir, e));
  if (!(await png.exists())) throw new UsageError(`manifest: ${e.file} does not exist`);
  const head = Buffer.from(await png.slice(0, 8).arrayBuffer());
  if (!head.equals(PNG_SIGNATURE)) throw new UsageError(`manifest: ${e.file} is not a PNG`);
}

/** Read and validate `dir/manifest.json`, and check every PNG it names is inside `dir` and is a PNG. */
export async function readManifest(dir: string): Promise<SnapshotManifest> {
  const path = join(dir, "manifest.json");
  const file = Bun.file(path);
  if (!(await file.exists())) throw new UsageError(`no manifest.json in ${dir}`);
  let raw: unknown;
  try {
    raw = JSON.parse(await file.text());
  } catch (e) {
    throw new UsageError(
      `manifest: ${path} is not JSON: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const manifest = parseManifest(raw);
  await inOrder(manifest.snapshots, async (e) => {
    await checkPng(dir, e);
    if (e.metrics !== undefined) await readMetricsFile(dir, e.metrics);
    return true;
  });
  return manifest;
}
