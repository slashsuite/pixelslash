import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { DiffIgnore, DiffOptions, IgnoreRect } from "./diff.ts";
import { pooledDiff } from "./diff-pool.ts";
import type { Region, Specks } from "./regions.ts";
import { elapsed, type Timings } from "./timings.ts";

export type RunManifest = {
  id: string;
  changedPixels: number;
  /** The one verdict: sizes differ, or a `change` region survives and clears the `diff` floors. */
  changed: boolean;
  /** Boxes of the changed pixels, largest first; `noise` ones do not make a run changed. */
  regions: Region[];
  /** Boxes dropped for being too small to be anything but a speck. */
  specks: Specks;
  /** Pixels inside an ignore area: not measured, so neither changed nor unchanged. */
  ignoredPixels: number;
  /** The ignore areas the diff skipped, clipped to the overlap. */
  ignored: IgnoreRect[];
  /** `identical-bytes` when both shots were the same bytes and nothing was diffed (ob 1948); absent when measured. */
  settledBy?: "identical-bytes";
  createdAt: string;
  label?: string;
  /** The diff options the run was compared with; absent when none were set. */
  diff?: DiffOptions;
  /** How long the run's steps took (ob 1791); absent in a manifest from before, and read as such. */
  timings?: Timings;
};

type FrameSize = { width: number; height: number };

export type WrittenRun = {
  manifest: RunManifest;
  /** The milliseconds `diffPngs` took. */
  diffMs: number;
  main: FrameSize;
  branch: FrameSize;
};

function newRunId(): string {
  return `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
}

function isSafeRunId(id: string): boolean {
  return /^[a-zA-Z0-9_-]+$/.test(id) && id.length > 0 && id.length <= 80;
}

export async function writeRunFiles(
  dest: string,
  input: {
    main: Buffer;
    branch: Buffer;
    label?: string | undefined;
    diff?: DiffOptions | undefined;
    ignore?: DiffIgnore | undefined;
    id?: string;
    createdAt?: string;
  },
): Promise<WrittenRun> {
  const diffStarted = performance.now();
  const diff = await pooledDiff(input.main, input.branch, input.diff, input.ignore);
  const diffMs = elapsed(diffStarted);
  const manifest: RunManifest = {
    id: input.id && isSafeRunId(input.id) ? input.id : newRunId(),
    changedPixels: diff.changedPixels,
    changed: diff.changed,
    regions: diff.regions,
    specks: diff.specks,
    ignoredPixels: diff.ignoredPixels,
    ignored: diff.ignored,
    ...(diff.settledBy === "identical-bytes" && { settledBy: diff.settledBy }),
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
  if (input.label) manifest.label = input.label;
  if (input.diff && Object.keys(input.diff).length > 0) manifest.diff = input.diff;
  await mkdir(dest, { recursive: true });
  await Bun.write(join(dest, "main.png"), input.main);
  await Bun.write(join(dest, "branch.png"), input.branch);
  // A pair of identical bytes draws no diff image; the report says so instead of showing one.
  if (diff.overlay) await Bun.write(join(dest, "diff.png"), diff.overlay);
  else await rm(join(dest, "diff.png"), { force: true });
  await Bun.write(join(dest, "manifest.json"), JSON.stringify(manifest));
  return {
    manifest,
    diffMs,
    main: { width: diff.mainWidth, height: diff.mainHeight },
    branch: { width: diff.branchWidth, height: diff.branchHeight },
  };
}

/** Write the finished run's timings into its `manifest.json`: known only after the report is made. */
export async function writeRunTimings(dest: string, manifest: RunManifest, timings: Timings) {
  manifest.timings = timings;
  await Bun.write(join(dest, "manifest.json"), JSON.stringify(manifest));
}
