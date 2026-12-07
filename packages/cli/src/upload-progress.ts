import type { UploadProgress } from "@slashsuite/pixelslash-engine";
import { uploadLine } from "./failure.ts";
import type { Io } from "./run.ts";

const PROGRESS_EVERY_MS = 15_000;

/** Calls `tick` every `everyMs` with the milliseconds since it began, until the function it returns is called. */
export type Ticker = (everyMs: number, tick: (elapsedMs: number) => void) => () => void;

const realTicker: Ticker = (everyMs, tick) => {
  const started = performance.now();
  const timer = setInterval(() => tick(performance.now() - started), everyMs);
  return () => clearInterval(timer);
};

/** What an upload is doing now. A count it does not take (`changed`, when the server diffs) is left out. */
function progressLine(p: UploadProgress, elapsedMs: number): string {
  const at = `${Math.round(elapsedMs / 1000)}s`;
  if (!p.opened) return `progress: opening the build, ${at}`;
  if (p.sent === p.total && !p.finalised) return `progress: finalizing, ${at}`;
  const changed = p.changed === undefined ? "" : `changed ${p.changed}, `;
  return `progress: measured ${p.measured}/${p.total}, ${changed}re-captured ${p.recaptured}, sent ${p.sent}/${p.total}, ${at}`;
}

/** One progress line on stderr every 15 s, moved or not, until the function it returns is called. */
function printProgress(io: Io, progress: UploadProgress, ticker: Ticker = realTicker): () => void {
  return ticker(PROGRESS_EVERY_MS, (ms) => io.stderr.write(`${progressLine(progress, ms)}\n`));
}

/** How long a stopped upload waits for the recapture browser to close before it exits anyway. */
const CLOSE_WAIT_MS = 2000;

const STOP_SIGNALS = [
  ["SIGTERM", 143],
  ["SIGINT", 130],
] as const;

/**
 * While `uploadSnapshots` runs, SIGTERM and SIGINT end the process the way a failure does:
 * the build left unfinished, the upload line and `UPLOAD FAILED: stopped by <signal>` last, exit
 * 143 or 130. Nothing is sent to the server on the way out. `process.exit` skips the caller's
 * `finally`, so the recapture browser is closed here, for at most 2 s. The progress lines run for as
 * long as the handlers do, and stop before the last lines. `off` ends both.
 */
export function watchUpload(
  io: Io,
  progress: UploadProgress,
  own: { close: () => Promise<void> } | undefined,
  ticker: Ticker | undefined,
) {
  const quiet = printProgress(io, progress, ticker);
  const handlers = STOP_SIGNALS.map(([signal, code]) => {
    const stop = async () => {
      quiet();
      const left = progress.buildId
        ? `pixelslash: build ${progress.buildId} is left unfinished\n`
        : "";
      io.stderr.write(`${left}${uploadLine(progress)}\nUPLOAD FAILED: stopped by ${signal}\n`);
      if (own) await Promise.race([own.close().catch(() => undefined), Bun.sleep(CLOSE_WAIT_MS)]);
      process.exit(code);
    };
    const handler = () => {
      void stop();
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  return {
    off: () => {
      quiet();
      for (const [signal, handler] of handlers) process.off(signal, handler);
    },
  };
}
