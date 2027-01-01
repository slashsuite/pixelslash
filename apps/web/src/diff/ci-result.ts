import { changedOf } from "@slashsuite/pixelslash-engine/diff";
import { and, eq } from "drizzle-orm";
import type { Db } from "#/db/db";
import { heldShot } from "#/db/markers";
import type { DiffOptions, DiffRegion, DiffResult, IgnoreRect, RegionMove } from "#/db/schema";
import { buildShots } from "#/db/schema-unchanged-shots";

/**
 * A CI project's results (ob 1727): the CLI diffs each shot against the baseline the server picked
 * and sends what it measured. The server never decodes a PNG for them; it checks that each result
 * is a result (the right shape, inside the image, its counts agreeing with each other and with the
 * status) and stores it as sent. One that fails is refused by name, and the shot is not measured
 * on the server instead.
 */

/** What an upload stores in `snapshots.ci_results`, unchecked until finalise. */
export type CiUpload = {
  /** The engine that measured the results, as the CLI reported it. */
  engineVersion: string;
  /** The shot's own size, read from its PNG header at upload: `branchWidth`/`branchHeight` must match. */
  image: { width: number; height: number };
  /**
   * One per baseline the CLI measured against; at most three (the shot, the accepted one when
   * carrying, and main's shot when a masked match needs its result against main).
   */
  results: { baselineId: string; status: unknown; diffResult: unknown; diffKey: string }[];
};

/** A result for one baseline that passed the checks. */
export type CheckedResult = {
  changed: boolean;
  diffResult: DiffResult;
  diffKey: string;
  engineVersion: string;
};

/** Why a shot's CI result was refused; becomes the shot's `diff_error` and part of the build's error. */
export class CiResultError extends Error {}

/** How many refused shots the build's error names; each shot keeps its own reason in `diff_error`. */
export const NAMED_REFUSALS = 3;

/**
 * The build's error when CI results were refused: the count and the first few shots by name, so
 * the line the CLI prints stays readable when every shot of a large run was refused.
 */
export function refusedMessage(refused: string[], total: number): string {
  const named = refused.slice(0, NAMED_REFUSALS).join("; ");
  const rest = refused.length - NAMED_REFUSALS;
  const more = rest > 0 ? `; and ${rest} more, each with its reason on the shot` : "";
  return (
    `this project diffs in CI and ${refused.length} of ${total} shots have no usable result; ` +
    `re-run the CI job. ${named}${more}`
  );
}

/** Error the build when CI results were refused, of every shot it holds, with a row or without. */
export async function assertNoneRefused(db: Db, buildId: string, refused: string[]) {
  if (refused.length === 0) return;
  const total = await db.$count(
    buildShots,
    and(eq(buildShots.buildId, buildId), heldShot(buildShots)),
  );
  throw new Error(refusedMessage(refused, total));
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function fail(what: string): never {
  throw new CiResultError(`invalid result: ${what}`);
}

function count(v: unknown, where: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0)
    fail(`${where} must be a non-negative integer`);
  return v;
}

function size(v: unknown, where: string): number {
  const n = count(v, where);
  if (n === 0) fail(`${where} must be positive`);
  return n;
}

type Box = { x: number; y: number; w: number; h: number };
type Area = { w: number; h: number };

/** A box that lies inside the overlap. */
function inside(box: Box, { w, h }: Area, where: string) {
  if (box.x + box.w > w || box.y + box.h > h) fail(`${where} lies outside the ${w}x${h} overlap`);
}

function rect(v: unknown, area: Area, where: string): IgnoreRect {
  if (!isObj(v)) fail(`${where} must be an object`);
  const out = {
    x: count(v.x, `${where}.x`),
    y: count(v.y, `${where}.y`),
    width: size(v.width, `${where}.width`),
    height: size(v.height, `${where}.height`),
  };
  inside({ x: out.x, y: out.y, w: out.width, h: out.height }, area, where);
  return out;
}

function int(v: unknown, where: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v)) fail(`${where} must be an integer`);
  return v;
}

function boxOf(v: unknown, where: string): Box {
  if (!isObj(v)) fail(`${where} must be an object`);
  return {
    x: count(v.x, `${where}.x`),
    y: count(v.y, `${where}.y`),
    w: size(v.w, `${where}.w`),
    h: size(v.h, `${where}.h`),
  };
}

/**
 * A `moved` region's move: whole px along one axis, and a source on Main that is the region's box
 * less the move, inside Main. Only a moved region carries one.
 */
function moveOf(v: unknown, to: Box, main: Area, where: string): RegionMove {
  if (!isObj(v)) fail(`${where} must be an object`);
  const dx = int(v.dx, `${where}.dx`);
  const dy = int(v.dy, `${where}.dy`);
  if ((dx === 0) === (dy === 0)) fail(`${where} must move along exactly one axis`);
  const from = boxOf(v.from, `${where}.from`);
  if (from.x !== to.x - dx || from.y !== to.y - dy || from.w !== to.w || from.h !== to.h)
    fail(`${where}.from must be the region's box less the move`);
  if (from.x + from.w > main.w || from.y + from.h > main.h)
    fail(`${where}.from lies outside the ${main.w}x${main.h} baseline`);
  return { dx, dy, from };
}

function kindOf(v: unknown, where: string): DiffRegion["kind"] {
  if (v !== "change" && v !== "noise" && v !== "shift" && v !== "moved")
    fail(`${where} must be change, noise, shift or moved`);
  return v;
}

function whyOf(v: unknown, where: string): { why?: string } {
  if (v === undefined) return {};
  if (typeof v !== "string" || v.length > 200) fail(`${where} must be a short string`);
  return { why: v };
}

function region(v: unknown, area: Area, main: Area, where: string): DiffRegion {
  if (!isObj(v)) fail(`${where} must be an object`);
  const kind = kindOf(v.kind, `${where}.kind`);
  const out: DiffRegion = {
    ...boxOf(v, where),
    changedPixels: count(v.changedPixels, `${where}.changedPixels`),
    antialiasedPixels: count(v.antialiasedPixels, `${where}.antialiasedPixels`),
    kind,
    ...whyOf(v.why, `${where}.why`),
  };
  inside(out, area, where);
  if (kind === "moved") out.move = moveOf(v.move, out, main, `${where}.move`);
  else if (v.move !== undefined) fail(`${where}.move is only for a moved region`);
  if (out.changedPixels + out.antialiasedPixels > out.w * out.h)
    fail(`${where} counts more pixels than its box holds`);
  return out;
}

function list<T>(v: unknown, where: string, max: number, each: (item: unknown, at: string) => T) {
  if (!Array.isArray(v) || v.length > max) fail(`${where} must be an array of at most ${max}`);
  return v.map((item, i) => each(item, `${where}[${i}]`));
}

const MAX_REGIONS = 10_000;

type Size = CiUpload["image"];

/** One side's size as the summary states it, which must be what that PNG's header says. */
function sizeOf(raw: Record<string, unknown>, side: "main" | "branch", png: Size): Size {
  const width = size(raw[`${side}Width`], `${side}Width`);
  const height = size(raw[`${side}Height`], `${side}Height`);
  const whose = side === "main" ? "the baseline's" : "the shot's";
  if (width !== png.width || height !== png.height)
    fail(`${side} size ${width}x${height} is not ${whose} ${png.width}x${png.height}`);
  return { width, height };
}

/** The summary's shape and its sizes, which must agree with the two PNGs' own headers. */
function shapeOf(raw: unknown, image: Size, against: Size): DiffResult {
  if (!isObj(raw)) fail("diffResult must be an object");
  const main = sizeOf(raw, "main", against);
  const branch = sizeOf(raw, "branch", image);
  const [mainWidth, mainHeight] = [main.width, main.height];
  const [branchWidth, branchHeight] = [branch.width, branch.height];
  const width = count(raw.width, "width");
  const height = count(raw.height, "height");
  if (width !== Math.min(mainWidth, branchWidth) || height !== Math.min(mainHeight, branchHeight))
    fail(`width/height ${width}x${height} is not the overlap of the two shots`);
  const sizeChanged = mainWidth !== branchWidth || mainHeight !== branchHeight;
  if (raw.sizeChanged !== sizeChanged) fail(`sizeChanged must be ${sizeChanged}`);
  if (!isObj(raw.specks)) fail("specks must be an object");
  const area = { w: width, h: height };
  return {
    changedPixels: count(raw.changedPixels, "changedPixels"),
    antialiasedPixels: count(raw.antialiasedPixels, "antialiasedPixels"),
    ignoredPixels: count(raw.ignoredPixels, "ignoredPixels"),
    ignored: list(raw.ignored, "ignored", MAX_REGIONS, (r, at) => rect(r, area, at)),
    specks: {
      count: count(raw.specks.count, "specks.count"),
      pixels: count(raw.specks.pixels, "specks.pixels"),
    },
    regions: list(raw.regions, "regions", MAX_REGIONS, (r, at) =>
      region(r, area, { w: mainWidth, h: mainHeight }, at),
    ),
    width,
    height,
    mainWidth,
    mainHeight,
    branchWidth,
    branchHeight,
    sizeChanged,
  };
}

/** The counts agree with each other: nothing counts more pixels than the overlap or its parts hold. */
function checkCounts(r: DiffResult): void {
  const area = r.width * r.height;
  if (r.ignoredPixels > area) fail("ignoredPixels exceeds the overlap");
  if (r.changedPixels + r.antialiasedPixels + r.ignoredPixels > area)
    fail("changed, anti-aliased and ignored pixels exceed the overlap");
  // A moved block keeps the pixels it explains, but they are not in the run's changedPixels.
  const boxed = r.regions
    .filter((g) => g.kind !== "moved")
    .reduce((n, g) => n + g.changedPixels, 0);
  if (boxed + r.specks.pixels > r.changedPixels)
    fail("the regions and specks count more pixels than changedPixels");
  if (r.specks.pixels < r.specks.count) fail("specks.pixels is fewer than specks.count");
}

function isSent(v: unknown): v is CiUpload["results"][number] {
  return isObj(v) && typeof v.baselineId === "string" && typeof v.diffKey === "string";
}

/** What the upload stored, read back: null when it stored no result. */
function uploadOf(stored: unknown): CiUpload | null {
  if (!isObj(stored) || !Array.isArray(stored.results) || stored.results.length === 0) return null;
  const { engineVersion, image, results } = stored;
  if (typeof engineVersion !== "string" || !results.every(isSent) || !isObj(image)) return null;
  const width = size(image.width, "image.width");
  const height = size(image.height, "image.height");
  return { engineVersion, image: { width, height }, results };
}

/** The baselines the upload stored a result for, checked or not. */
export const sentBaselineIds = (stored: unknown): string[] =>
  isObj(stored) && Array.isArray(stored.results)
    ? stored.results.flatMap((r) =>
        isObj(r) && typeof r.baselineId === "string" ? r.baselineId : [],
      )
    : [];

/** A shot as an error names it. */
export const shotLabel = (shot: { name: string; viewport: string; theme: string }) =>
  `${shot.name} (${shot.viewport}, ${shot.theme})`;

/** The baseline a result is checked against: its id, and its size from its PNG header. */
export type CheckedAgainst = { id: string; size: Size };

/**
 * Check the result a CI run sent for `baseline`. Throws `CiResultError` naming the reason: no
 * result at all, none for this baseline (the CLI measured against a pick that is no longer the
 * server's), or one that is not a result.
 */
export function checkCiResult(
  stored: unknown,
  baseline: CheckedAgainst,
  options: DiffOptions,
): CheckedResult {
  const baselineId = baseline.id;
  const upload = uploadOf(stored);
  if (!upload) throw new CiResultError("no result: the CLI sent no diff for this shot");
  const sent = upload.results.find((r) => r.baselineId === baselineId);
  if (!sent) {
    const ids = upload.results.map((r) => r.baselineId).join(", ");
    throw new CiResultError(
      `stale baseline: the CLI measured against ${ids}, the server picked ${baselineId}`,
    );
  }
  const status: unknown = sent.status;
  if (status !== "changed" && status !== "unchanged") fail("status must be changed or unchanged");
  const diffResult = shapeOf(sent.diffResult, upload.image, baseline.size);
  checkCounts(diffResult);
  const changed = changedOf(diffResult, options);
  if ((status === "changed") !== changed)
    fail(`status ${status} does not follow from the result under the shot's thresholds`);
  return { changed, diffResult, diffKey: sent.diffKey, engineVersion: upload.engineVersion };
}
