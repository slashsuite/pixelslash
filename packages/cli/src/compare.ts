import { resolve } from "node:path";
import {
  UsageError,
  a11yLines,
  changeLines,
  compareSnapshots,
  type SnapshotCompareResult,
  newUploadProgress,
  notComparedLines,
  notComparedSummary,
  timingLine,
} from "@slashsuite/pixelslash-engine";
import type { Io } from "./run.ts";
import { readFlagPairs, takeJson } from "./args.ts";
import { ESCALATE, INTERNAL_EXIT, failedLines } from "./failure.ts";

export const COMPARE_USAGE =
  "pixelslash compare MAIN_DIR BRANCH_DIR [--out DIR] [--json]\nBoth are `pixelslash capture` snapshot dirs. No design system, no server.\nExit 0 whether or not anything changed: a CI gate reads `--json`'s counts.\nA shot the diff cannot measure is `not compared` in the report and the summary, and the exit is 7. " +
  ESCALATE;

/** The counts line, byte for byte as a script parses it; `, N not compared` only when some were. */
function countsLine(r: SnapshotCompareResult): string {
  const failed = r.failed.length > 0 ? `, ${r.failed.length} not compared` : "";
  return `pixelslash: ${r.changed.length} changed, ${r.unchanged.length} unchanged, ${r.added.length} new, ${r.removed.length} removed${failed}`;
}

/** `--json`: the counts a gate reads, where the report is, and each changed, new, removed and not compared shot. */
function compareJson(r: SnapshotCompareResult) {
  return {
    counts: {
      changed: r.changed.length,
      unchanged: r.unchanged.length,
      new: r.added.length,
      removed: r.removed.length,
      notCompared: r.failed.length,
      mismatched: r.mismatched.length,
    },
    report: r.indexPath,
    changed: r.changed,
    new: r.added,
    removed: r.removed,
    notCompared: r.failed,
    timings: r.timings,
  };
}

/** The run went on and the report is written, but shots were not measured: loud, never exit 1. */
function failCompare(failed: SnapshotCompareResult["failed"], io: Io): number {
  const lines = failedLines(
    "compare",
    "compare",
    notComparedSummary({ failed }),
    newUploadProgress(),
  );
  io.stderr.write(`${lines.join("\n")}\n`);
  return INTERNAL_EXIT;
}

/** `pixelslash compare MAIN_DIR BRANCH_DIR`: diff two shot dirs locally. Exit 0; 2 on a bad dir or manifest; 7 when the diff threw on a shot, which is then `not compared`. */
export async function runCompare(argv: string[], io: Io): Promise<number> {
  const { json, rest: args } = takeJson(argv);
  const [mainDir, branchDir, ...rest] = args;
  if (!mainDir || mainDir.startsWith("--") || !branchDir || branchDir.startsWith("--"))
    throw new UsageError("need a MAIN_DIR and a BRANCH_DIR");
  const { out = "pixelslash-compare" } = readFlagPairs(rest, ["out"]);
  const r = await compareSnapshots(
    { mainDir: resolve(mainDir), branchDir: resolve(branchDir), out: resolve(out) },
    { warn: (m) => io.stderr.write(`${m}\n`) },
  );
  io.stderr.write(`${timingLine(r.timings)}\n`);
  if (json) io.stdout.write(`${JSON.stringify(compareJson(r), null, 2)}\n`);
  else printSummary(r, io);
  return r.failed.length === 0 ? 0 : failCompare(r.failed, io);
}

/** The human summary: the counts line, the names, any fingerprint warning and the report's path. */
function printSummary(r: SnapshotCompareResult, io: Io): void {
  io.stdout.write(`${countsLine(r)}\n`);
  for (const line of [...changeLines(r), ...notComparedLines(r), ...a11yLines(r)])
    io.stdout.write(`${line}\n`);
  if (r.mismatched.length > 0)
    io.stdout.write(`fingerprint: ${r.mismatched.length} differ (diffed anyway)\n`);
  io.stdout.write(`report: file://${r.indexPath}\n`);
}
