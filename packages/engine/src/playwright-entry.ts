// What `@slashsuite/pixelslash-playwright` takes from the engine, and nothing else (PS-237). Its bundle
// runs under plain Node, so this entry is the one place that decides what the bundle pulls in: no
// module reachable from here may touch a Bun API. `packages/playwright/test` bundles it and fails on a
// `Bun` reference.
export { keepNativeRaf, settleCapture } from "./settle.ts";
export { fontSetHash, imageId, type Fingerprint } from "./fingerprint.ts";
export { identity, metricsPath, pngPath } from "./snapshot-paths.ts";
export { METRICS_SUFFIX, metricsText, type Metrics } from "./metrics-entry.ts";
export { measureMetrics } from "./metrics-walk.ts";
export { MASK_COLOR, maskLocators, measureIgnore, toImageRects } from "./page-areas.ts";
export type { SnapshotEntry, SnapshotManifest } from "./snapshot.ts";
export { unmatchedTally } from "./unmatched.ts";

import type { Page } from "playwright";

// The CLI and the independently bundled helper must find the same recorder on this page.
const recorder = Symbol.for("pixelslash.walkthrough");
type RecordingPage = Page & { [recorder]?: (name: string) => Promise<void> };

export function bindSteps(page: RecordingPage, record: (name: string) => Promise<void>): void {
  page[recorder] = record;
}

export async function step(page: RecordingPage, name: string): Promise<void> {
  const record = page[recorder];
  if (!record) throw new Error("step requires the page supplied by pixelslash walkthrough");
  await record(name);
}
