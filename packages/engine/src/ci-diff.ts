import {
  type DiffIgnore,
  type DiffOptions,
  type DiffSummary,
  ENGINE_VERSION,
  type PixelDiff,
  measurePngs,
  summarizeDiff,
} from "./diff.ts";
import type { MaskRect } from "./config-areas.ts";
import type { SnapshotEntry } from "./snapshot.ts";
import { createHash } from "node:crypto";
import { readPngSize } from "./identical.ts";
import { inOrder } from "./in-order.ts";
import { type AreaShot, chooseMain, passesOwnAreas } from "./masked-match.ts";

/**
 * The CLI's half of a project that diffs in CI (ob 1727). The server picks each shot's baseline
 * (`POST /api/v1/builds/:id/baselines`) and this measures the shot against it, with the same
 * engine the server's own diff runs, so it can check and store the result without decoding a PNG.
 * Nothing here picks a baseline: the server does. Deciding a carry, which compares environments, is
 * `check`'s `settle()`, which mirrors the server's `diffOne`.
 */

export type DiffLocation = "ci" | "server";

/** One baseline as the server returns it. */
export type PickedShot = {
  id: string;
  image_url: string;
  fingerprint: unknown;
  ignore: MaskRect[];
  /**
   * The sha256 of the baseline's PNG, as the server stored it. Absent from a server that does not
   * send it, and null for a baseline stored before the server hashed uploads: either way the
   * baseline is fetched, as it always was.
   */
  sha256?: string | null;
  /** The PNG's size, so the CLI clips areas as the server does; absent or null when not known. */
  size?: { width: number; height: number } | null;
};

/** The server's pick for one shot key. */
export type BaselinePick = {
  baseline: PickedShot | null;
  /** Set when `baseline` holds an undecided change (ob 1712); `accepted` is then the fallback. */
  carry: string | null;
  accepted: PickedShot | null;
  /**
   * A `ci` project's: main's pick for the key from another branch, when it is not `baseline` and is
   * from the shot's environment. Absent: `baseline` is main's pick, or there is none to measure.
   */
  main?: PickedShot;
  /**
   * Present when main's pick is another branch's and declares an ignore area: the default branch's
   * shot, null when it holds none. Main's shot is this one when the pick's area could hide a
   * difference the shot does not ignore itself (`chooseMain`).
   */
  main_behind_area?: PickedShot | null;
  /**
   * True when `baseline` is the branch's own previous shot and `main` has moved under it (a rebase):
   * a shot that is `main`'s by `chooseMain` is then measured against `main` alone.
   */
  main_moved?: true;
};

function isPicked(v: unknown): v is PickedShot | null {
  if (v === null) return true;
  if (typeof v !== "object") return false;
  const { id, image_url, ignore } = { id: null, image_url: null, ignore: null, ...v };
  return typeof id === "string" && typeof image_url === "string" && Array.isArray(ignore);
}

/** The main fields of a `ci` project's entry, each absent or well formed. */
function isMainFields(v: object): boolean {
  const none = { main: undefined, main_behind_area: undefined, main_moved: undefined };
  const { main, main_behind_area: behind, main_moved: moved } = { ...none, ...v };
  return (
    (main === undefined || (main !== null && isPicked(main))) &&
    (behind === undefined || isPicked(behind)) &&
    (moved === undefined || moved === true)
  );
}

/** One entry of the server's reply, checked before the CLI fetches what it names. */
export function isBaselinePick(v: unknown): v is BaselinePick {
  if (typeof v !== "object" || v === null) return false;
  const { baseline, carry, accepted } = { baseline: null, carry: null, accepted: null, ...v };
  return (
    isPicked(baseline) &&
    isPicked(accepted) &&
    (carry === null || typeof carry === "string") &&
    isMainFields(v)
  );
}

/** What the server stores per baseline measured against: the result and its mask beside it. */
export type CiResult = {
  baselineId: string;
  status: "changed" | "unchanged";
  diffResult: DiffSummary;
  mask: Buffer;
  /**
   * `main` for the result against main's shot that a masked match needs: it is not the shot's
   * verdict, so it counts no change, asks for no re-capture and gets no note.
   */
  against?: "main";
};

/** What of a manifest entry the measure reads: its options and its ignore areas. */
export type MeasuredShot = Pick<SnapshotEntry, "diff" | "ignore">;

/**
 * How a shot is measured: `measurePngs` here. The CLI passes the diff pool's (`pooledMeasure`, Bun
 * only); this module stays free of it, since the web app imports it.
 */
export type Measure = (
  main: Buffer,
  branch: Buffer,
  options: DiffOptions,
  ignore: DiffIgnore,
) => (PixelDiff & { overlay: Buffer }) | Promise<PixelDiff & { overlay: Buffer }>;

/** The baseline the shot is measured against: the server's pick and its bytes. */
type Against = { picked: PickedShot; main: Buffer };

async function measure(
  shot: MeasuredShot,
  png: Buffer,
  { picked, main }: Against,
  by: Measure,
): Promise<CiResult> {
  // Always measured, never the identical-bytes shortcut: the upload carries a mask for every result.
  const result = await by(main, png, shot.diff ?? {}, { main: picked.ignore, branch: shot.ignore });
  return {
    baselineId: picked.id,
    status: result.changed ? "changed" : "unchanged",
    diffResult: summarizeDiff(result),
    mask: result.overlay,
  };
}

/**
 * `measureShot` with its measure: `measureShotWith(pooledMeasure)` in the CLI, which diffs in the
 * run's diff pool.
 */
export function measureShotWith(by: Measure) {
  /**
   * Measure a shot against every shot the server named: `baseline`, and `accepted` when it is
   * another one. Whether the environments match and which way a carry falls stay the server's call;
   * finalise reads the result for the baseline it settles on and ignores the other. A branch rebased
   * onto main's pick measures a shot that is the pick's against it alone (`main_moved`). When a
   * result is `unchanged` only through an area the shot does not declare, the shot is measured
   * against main's shot too, if that is another one (`against: "main"`). At most three.
   */
  return async (
    shot: MeasuredShot,
    png: Buffer,
    sent: BaselinePick,
    fetchPng: (picked: PickedShot) => Promise<Buffer>,
  ): Promise<CiResult[]> => {
    const mine = areaShot({
      ignore: shot.ignore ?? [],
      sha256: sha256Of(png),
      size: readPngSize(png),
    });
    const target = mainOf(sent, mine);
    const pick = sent.main_moved && target && target === sent.main ? movedTo(target) : sent;
    const named = [pick.baseline, pick.accepted].filter((p): p is PickedShot => p !== null);
    const distinct = named.filter((p, i) => named.findIndex((q) => q.id === p.id) === i);
    const results: CiResult[] = [];
    await inOrder(distinct, async (picked) => {
      results.push(await measure(shot, png, { picked, main: await fetchPng(picked) }, by));
      return true;
    });
    // No same-bytes shortcut: the server's `maskedMatch` compares image keys, which an old-layout
    // baseline does not share with the same bytes, and an extra result is only ignored.
    const masked = results.some(
      (r) =>
        r.status === "unchanged" && passesOwnAreas(r.diffResult.ignored, mine.ignore, r.diffResult),
    );
    if (masked && target && !distinct.some((p) => p.id === target.id)) {
      const main = await fetchPng(target);
      results.push({
        ...(await measure(shot, png, { picked: target, main }, by)),
        against: "main",
      });
    }
    return results;
  };
}

const sha256Of = (png: Uint8Array) => createHash("sha256").update(png).digest("hex");

type Sized = {
  ignore: MaskRect[];
  sha256?: string | null | undefined;
  size?: { width: number; height: number } | null | undefined;
};

const areaShot = ({ ignore, sha256, size }: Sized): AreaShot => ({
  ignore,
  imageSha256: sha256 ?? null,
  imageSize: size ?? null,
});

/**
 * Main's shot for this shot, as the server's `mainFor` chooses it: `main`, else `baseline` when the
 * server sent no `main` (it is main's pick, or none is), unless `main_behind_area` takes its place.
 */
function mainOf(pick: BaselinePick, shot: AreaShot): PickedShot | undefined {
  const raw = pick.main ?? pick.baseline ?? undefined;
  const wrap = (p: PickedShot) => Object.assign(areaShot(p), { p });
  const behind =
    pick.main_behind_area === undefined
      ? undefined
      : { shot: pick.main_behind_area === null ? undefined : wrap(pick.main_behind_area) };
  return chooseMain(raw && wrap(raw), behind, shot)?.p;
}

/** The pick `baselineFor` makes for a shot the rebase moved: main's, with no carry. */
const movedTo = (main: PickedShot): BaselinePick => ({
  baseline: main,
  carry: null,
  accepted: null,
});

/** `measureShot` on this thread, with `measurePngs`: what the web app's tests drive. */
export const measureShot = measureShotWith(measurePngs);

/**
 * The pick without the shots that are this PNG's own bytes (same sha256, known only when the server
 * sent one). Such a shot is unchanged by definition, so nothing is fetched or diffed for it; the
 * same pick comes back when none is. A null or absent hash never matches.
 */
export function withoutSame(pick: BaselinePick, sha256: string): BaselinePick {
  const same = (p: PickedShot | null) =>
    p !== null && typeof p.sha256 === "string" && p.sha256 === sha256;
  if (!same(pick.baseline) && !same(pick.accepted)) return pick;
  return {
    ...pick,
    baseline: same(pick.baseline) ? null : pick.baseline,
    accepted: same(pick.accepted) ? null : pick.accepted,
  };
}

/**
 * Whether the server can settle this PNG by hash, with no result sent: every shot it named, main's
 * included, has the PNG's own sha256 and a known size, so whichever of them finalise reads is the
 * same bytes. False when it named no baseline.
 */
export function allSame(pick: BaselinePick, sha256: string): boolean {
  const { baseline, accepted, main, main_behind_area: behind } = pick;
  const named = [baseline, accepted, main, behind].filter((p): p is PickedShot => p != null);
  return baseline !== null && named.every((p) => p.sha256 === sha256 && p.size != null);
}

export { ENGINE_VERSION };
