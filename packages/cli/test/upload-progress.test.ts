import { afterAll, describe, expect, test } from "vitest";
import type { Ticker } from "../src/upload-progress.ts";
import { runUpload } from "../src/upload.ts";
import { capture, cleanup, solidPng } from "./support.ts";
import { changedBaselines, fakeUploadApi, gitRepo, snapshotDir } from "./upload-support.ts";

afterAll(cleanup);

type Fetch = ReturnType<typeof fakeUploadApi>["fetch"];

/** A ticker the test moves by hand: `tick` is 15 s passing, and does nothing once it is stopped. */
function handTicker() {
  let ms = 0;
  let every = 0;
  let onTick: ((elapsedMs: number) => void) | undefined;
  const ticker: Ticker = (everyMs, tick) => {
    every = everyMs;
    onTick = tick;
    return () => {
      onTick = undefined;
    };
  };
  const tick = () => {
    ms += every;
    onTick?.(ms);
  };
  return { ticker, tick, running: () => onTick !== undefined, every: () => every };
}

/** One `upload` of a one-shot dir in which 15 s pass while each request is out, and once after the end. */
async function upload(fetch: Fetch, ticking = true) {
  const [cwd, dir, cap, hand] = [await gitRepo(), await snapshotDir(), capture(), handTicker()];
  const ran = runUpload([dir, "--server", "https://ps.example"], cap.io, {
    fetch: (url, init) => {
      if (ticking) hand.tick();
      return fetch(url, init);
    },
    cwd,
    env: { PIXELSLASH_TOKEN: "psci_t" },
    recapture: async () => ({ png: solidPng(4, 4, [1, 2, 3, 255]), ignore: [], media: [] }),
    ticker: hand.ticker,
  });
  const error = await ran.then(
    () => undefined,
    (err: unknown) => err,
  );
  hand.tick();
  const progress = cap.stderr.split("\n").filter((l) => l.startsWith("progress: "));
  return { cap, hand, error, progress };
}

/** stdout less what differs between two temp repos: the commit and the report's path. */
const withoutPaths = (stdout: string) =>
  stdout.replaceAll(/\([0-9a-f]{7} on/g, "(sha on").replaceAll(/file:\S+/g, "file");

describe("upload progress on stderr", () => {
  test("a line every 15 s: opening, then the counts, then finalizing, and none after the end", async () => {
    const { cap, hand, error, progress } = await upload(changedBaselines().fetch);
    expect(error).toBeUndefined();
    expect(hand.every()).toBe(15_000);
    expect(progress[0]).toBe("progress: opening the build, 15s");
    expect(progress[1]).toBe("progress: measured 0/1, re-captured 0, sent 0/1, 30s");
    expect(progress.at(-2)).toMatch(
      /^progress: measured 1\/1, changed 1, re-captured 2, sent 0\/1, \d+s$/,
    );
    expect(progress.at(-1)).toMatch(/^progress: finalizing, \d+s$/);
    expect(hand.running()).toBe(false);
    expect(cap.stderr).toMatch(
      /\ntiming: 1 shot, diff \S+s, re-capture \S+s \(1 worker\), upload \S+s \(requests \S+s, finalize \S+s, 1 worker\), total \S+s\n$/,
    );
  });

  test("an upload that diffs nothing itself gives no changed count", async () => {
    // This server names no diff location, so it has no baselines to diff against here.
    const { progress } = await upload(fakeUploadApi().fetch);
    expect(progress).toContainEqual(
      expect.stringMatching(/^progress: measured 1\/1, re-captured 0, sent 0\/1, \d+s$/),
    );
  });

  test("a failed upload stops the lines", async () => {
    const { hand, error, progress } = await upload(fakeUploadApi(401).fetch);
    expect(error).toBeInstanceOf(Error);
    expect(progress).toEqual(["progress: opening the build, 15s"]);
    expect(hand.running()).toBe(false);
  });

  test("stdout is the same with and without them", async () => {
    const [with15s, without] = [
      await upload(changedBaselines().fetch),
      await upload(changedBaselines().fetch, false),
    ];
    expect(without.progress).toEqual([]);
    expect(with15s.progress.length).toBeGreaterThan(0);
    expect(withoutPaths(with15s.cap.stdout)).toBe(withoutPaths(without.cap.stdout));
  });
});
