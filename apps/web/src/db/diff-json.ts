/* The JSON a `snapshots` row stores for its diff, and a flaky shot its evidence, as typed columns of `schema.ts`. */

import type { FlakyPolicy } from "./schema";

/** The diff threshold a shot is compared with; the same keys as the engine's `DiffOptions`. */
export type DiffOptions = {
  threshold?: number;
  minChangedPixels?: number;
  minChangedRatio?: number;
  mergeDistance?: number;
  minRegionArea?: number;
  noiseAmplitude?: number;
  maxShift?: number;
};

/**
 * Where one option's value came from (ob 1495): the uploaded config (its variant, route and project
 * layers, merged by the CLI), or a reviewer's override in the review UI, for the test or for one
 * variant of it. `by` is the GitHub login, `at` epoch ms.
 */
export type OptionSource =
  | { from: "config" }
  | { from: "ui"; scope: "test" | "variant"; by: string; at: number };

/**
 * The options a shot was measured with and where each came from (ob 1495). A key in neither the
 * config nor an override is left out, so the engine default applies to it.
 */
export type ResolvedDiff = {
  options: DiffOptions;
  sources: Partial<Record<keyof DiffOptions, OptionSource>>;
  /** Ignore boxes drawn in the review UI (ob 1499), on top of the shot's own; absent when none. */
  ignore?: UiIgnoreBox[];
};

/** A rectangle in image px that the diff skips; the same shape as the engine's `IgnoreRect`. */
export type IgnoreRect = { x: number; y: number; width: number; height: number };

/** An ignore box drawn in the review UI (ob 1499): its rect, scope, who drew it, when (epoch ms). */
export type UiIgnoreBox = IgnoreRect & {
  id: string;
  scope: "test" | "variant";
  by: string;
  at: number;
};

export type RegionKind = "change" | "noise" | "shift" | "moved";

/** A rectangle in image px, the same shape as the engine's `Rect`. */
type Rect = { x: number; y: number; w: number; h: number };

/** How a `moved` block moved: by `dx`, `dy` whole px, from `from` on Main. The engine's `Move`. */
export type RegionMove = { dx: number; dy: number; from: Rect };

/** A box of differing pixels, the same shape as the engine's `Region` (ob 1486, 1487). */
export type DiffRegion = {
  x: number;
  y: number;
  w: number;
  h: number;
  changedPixels: number;
  antialiasedPixels: number;
  /**
   * Only `change` and `moved` make a shot changed; a `noise` or `shift` box is kept for the
   * reviewer. A `moved` box is a block that moved intact: its pixels are not counted as changed.
   */
  kind: RegionKind;
  why?: string;
  /** On a `moved` region only: the box is the block on Branch, `move.from` where it sat on Main. */
  move?: RegionMove;
};

/**
 * What the diff measured for one shot, as stored. `null` means it was not compared: no
 * baseline (`new`), a removed shot, or a fingerprint that needs a re-baseline.
 */
export type DiffResult = {
  changedPixels: number;
  antialiasedPixels: number;
  /** Pixels of the overlap inside an ignore area: skipped, so neither changed nor unchanged. */
  ignoredPixels: number;
  ignored: IgnoreRect[];
  /** Boxes dropped below `minRegionArea`: counted, never silently lost. */
  specks: { count: number; pixels: number };
  regions: DiffRegion[];
  /** The overlap that was measured; `main*` and `branch*` are both shots, which may differ. */
  width: number;
  height: number;
  mainWidth: number;
  mainHeight: number;
  branchWidth: number;
  branchHeight: number;
  /** The shots are different sizes: `changed`, and only the overlap was measured. */
  sizeChanged: boolean;
  /** Set when the shots were the same bytes, so nothing was decoded or diffed (ob 1948). */
  settledBy?: "identical-bytes";
  /**
   * The undecided shot this one was compared with first and differs from. Set only on a result that
   * keeps an older carry (`diff/open-carries.ts`), so a resumed run does not compare the two again.
   */
  differsFrom?: string;
};

/** What the project's model said a `change` region is (ob 1473). */
export const AI_LABELS = ["intended", "unintended", "noise"] as const;
export type AiLabel = (typeof AI_LABELS)[number];

/** One `change` region the model explained, keyed by its box so it pairs with `regions`. */
export type AiRegionNote = {
  x: number;
  y: number;
  w: number;
  h: number;
  label: AiLabel;
  /** One short sentence: what changed in the region. */
  explanation: string;
};

/**
 * The model's account of a shot's `change` regions (ob 1473). It explains what the diff found and
 * never adds a region: a region it could not explain is left out, and a shot with none explained
 * stores no review at all, so the page says "skip: no judge".
 */
export type AiReview = {
  model: string;
  /** Epoch ms of the explanation. */
  at: number;
  regions: AiRegionNote[];
  /** The project opted in and every `change` region was labelled noise: accepted without a reviewer. */
  autoPassed: boolean;
  /** The tokens of the calls whose notes are stored (PS-233); absent on a review older than that. */
  usage?: AiUsage;
};

/**
 * The tokens a set of model calls spent (PS-233), as the endpoint's replies reported them: only calls
 * whose answer was stored are counted, never a failed one. `reported` of `calls` said their usage;
 * the sums cover those only, and with `reported` 0 they are null: no count was reported.
 */
export type AiUsage = {
  calls: number;
  reported: number;
  input: number | null;
  output: number | null;
  total: number | null;
};

/**
 * How long the CLI's steps took for a build (ob 1791), in whole milliseconds, as the CLI sent it at
 * finalize. A step the run did not do is absent, never 0. Numbers and shot names only.
 */
export type BuildTimings = {
  totalMs: number;
  /** Launching the browser, once per run. */
  browserLaunchMs?: number;
  /** The capture's wall clock; `captureMs` is the workers' time added up, so it can be more. */
  captureWallMs?: number;
  workers?: { capture?: number; upload?: number };
  /** The machine the CLI ran on: its cores, and the one-minute load average at the run's start and end. */
  host?: { cores: number; loadStart: number; loadEnd: number };
  captureMs?: number;
  /** Parts of `captureMs`, summed over the shots (`storyMs` sits inside `settleMs`). */
  navigateMs?: number;
  settleMs?: number;
  screenshotMs?: number;
  setupMs?: number;
  storyMs?: number;
  measureMs?: number;
  settle?: TimedSettle;
  diffMs?: number;
  judgeMs?: number;
  upload?: {
    totalMs: number;
    /** `p50Ms`, `p90Ms`, `maxMs` are one request's latency; `wallMs` is the kind's first start to last end. A build from an older CLI has only the first three. */
    batches: {
      step: string;
      count: number;
      ms: number;
      p50Ms?: number;
      p90Ms?: number;
      maxMs?: number;
      wallMs?: number;
      /** The server's own split of these requests (its `Server-Timing` parts, summed, in ms); absent from a CLI or a server from before it. */
      server?: Record<string, number>;
    }[];
  };
  shots: TimedShot[];
};

/** How long each settle condition waited, in the order they run. */
export type TimedSettle = {
  fontsMs: number;
  imagesMs: number;
  networkIdleMs: number;
  framesMs: number;
  /** The wait for the page's main thread to go idle; absent from a build an older CLI uploaded. */
  idleMs?: number;
};

/** One shot's steps and, when the CLI sent them, the parts of its capture. */
type TimedShot = {
  name: string;
  captureMs?: number;
  diffMs?: number;
  judgeMs?: number;
  navigateMs?: number;
  settleMs?: number;
  screenshotMs?: number;
  setupMs?: number;
  storyMs?: number;
  measureMs?: number;
  settle?: TimedSettle;
};

/** One sentence of a build's summary and the shots it describes, for links. */
export type AiSummarySentence = { text: string; shots: string[] };

/**
 * The project model's summary of a build (ob 1668): written from the stored measurements and region
 * notes, never from the images. It is text for the reviewer and decides nothing.
 */
export type AiSummary = {
  model: string;
  /** Epoch ms of the summary. */
  at: number;
  sentences: AiSummarySentence[];
  /**
   * The model's closing sentence on whether the changes match the brief: its read, never a verdict.
   * Absent when the build had no brief or the model wrote none.
   */
  match?: AiSummarySentence;
  /** The summary call's tokens (PS-233); absent on a summary older than that. */
  usage?: AiUsage;
};

/**
 * One build's evidence that a shot is flaky (ob 1724): the CLI captured it again and the captures
 * disagreed. Run 1 is the shot itself (`imageKey`); `captures` are the re-captures, run 2 onwards,
 * stored beside it. `regions` are where each differing run differed from run 1.
 */
export type FlakeEvidence = {
  buildId: string;
  snapshotId: string;
  imageKey: string;
  /** The re-captures that were stored, by run number; a part that was not a PNG is not. */
  captures: { run: number; key: string }[];
  runs: number;
  differed: number[];
  regions: { run: number; regions: DiffRegion[] }[];
  engineVersion: string;
  policy: FlakyPolicy;
  at: number;
};
