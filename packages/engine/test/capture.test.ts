import { describe, expect, test } from "vitest";
import {
  roomyShm,
  settleCapture,
  trackInflight,
  type Inflight,
  type SettlePage,
} from "../src/capture.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
/** `n` ticks, one after another. */
const ticks = async (n: number): Promise<void> => {
  if (n === 0) return;
  await tick();
  return ticks(n - 1);
};
/** `expect.any(Number)`, typed as what it is checked against. */
const aNumber: unknown = expect.any(Number);

describe("settleCapture", () => {
  test("with no tracker it waits fonts, images loaded then decoded, networkidle, then two frames, in order", async () => {
    const calls: string[] = [];
    const pending: Array<() => void> = [];
    const gated = (label: string) => {
      calls.push(label);
      return new Promise<void>((resolve) => pending.push(resolve));
    };
    const page: SettlePage = {
      evaluate: () => gated("evaluate"),
      waitForFunction: () => gated("waitForFunction"),
      waitForLoadState: (state) => gated(`loadState:${state}`),
    };
    const release = () => pending.shift()!();
    const done = settleCapture(page, 5_000);
    await tick();
    expect(calls).toEqual(["evaluate"]);
    release();
    await tick();
    expect(calls).toEqual(["evaluate", "waitForFunction"]);
    release();
    await tick();
    // The decode runs once every image has loaded.
    expect(calls).toEqual(["evaluate", "waitForFunction", "evaluate"]);
    release();
    await tick();
    expect(calls).toEqual(["evaluate", "waitForFunction", "evaluate", "loadState:networkidle"]);
    release();
    await tick();
    expect(calls).toEqual([
      "evaluate",
      "waitForFunction",
      "evaluate",
      "loadState:networkidle",
      "evaluate",
    ]);
    release();
    // Each condition is timed apart (PS-195).
    expect(await done).toEqual({
      fontsMs: aNumber,
      imagesMs: aNumber,
      networkIdleMs: aNumber,
      framesMs: aNumber,
      idleMs: 0,
    });
  });

  test("is bounded: a page that never settles rejects at the timeout", async () => {
    const page: SettlePage = {
      evaluate: () => new Promise<never>(() => {}),
      waitForFunction: () => new Promise<never>(() => {}),
      waitForLoadState: () => new Promise<never>(() => {}),
    };
    const started = Date.now();
    await expect(settleCapture(page, 40)).rejects.toThrow(/capture settle exceeded 40ms/);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

/**
 * What an `evaluate` call is waiting on: the idle wait is the one called with a budget, the decode is
 * the one whose source decodes, the fonts are the first call, and the rest are frames.
 */
function evaluated(calls: string[], callback: unknown, arg: unknown): string {
  if (arg !== undefined) return "idle";
  if (String(callback).includes(".decode(")) return "decode";
  return calls.includes("fonts") ? "frames" : "fonts";
}

/** A page that records its calls, with `evaluate` (fonts, decode, frames, idle) and `waitForFunction` answering at once. */
function recordingPage(calls: string[]): SettlePage {
  return {
    evaluate: async (callback, arg) => void calls.push(evaluated(calls, callback, arg)),
    waitForFunction: async () => void calls.push("waitForFunction"),
    waitForLoadState: async (state) => void calls.push(`loadState:${state}`),
  };
}

/** A page's request events, fired by hand. */
function eventPage() {
  const listeners = new Map<string, Array<() => void>>();
  return {
    on(event: string, listener: () => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    },
    emit(event: string) {
      for (const listener of listeners.get(event) ?? []) listener();
    },
  };
}

describe("settleCapture with an in-flight tracker", () => {
  test("waits for the count to reach zero before the frames, and never asks for networkidle", async () => {
    const events = eventPage();
    const inflight = trackInflight(events);
    events.emit("request");
    const calls: string[] = [];
    const done = settleCapture(recordingPage(calls), 5_000, inflight);
    await tick();
    // Fonts and images are done; the one request holds the network wait, so no frames yet.
    expect(calls).toEqual(["fonts", "waitForFunction", "decode"]);
    events.emit("requestfinished");
    const steps = await done;
    expect(calls).toEqual(["fonts", "waitForFunction", "decode", "frames", "idle"]);
    expect(steps.networkIdleMs).toBeGreaterThanOrEqual(0);
  });

  test("asks for the idle callback with what is left of the budget", async () => {
    const inflight = trackInflight(eventPage());
    const budgets: unknown[] = [];
    const page: SettlePage = {
      evaluate: async (_callback, arg) => {
        if (arg !== undefined) budgets.push(arg);
      },
      waitForFunction: async () => {},
      waitForLoadState: async () => {},
    };
    await settleCapture(page, 5_000, inflight);
    expect(budgets).toHaveLength(1);
    expect(budgets[0]).toBeGreaterThan(4_000);
    expect(budgets[0]).toBeLessThanOrEqual(5_000);
  });

  test("a request that starts during the frames makes it wait again", async () => {
    const events = eventPage();
    const inflight = trackInflight(events);
    const calls: string[] = [];
    const page: SettlePage = {
      evaluate: async (callback, arg) => {
        const step = evaluated(calls, callback, arg);
        calls.push(step);
        // A request starts inside the first frame pair.
        if (step === "frames" && calls.filter((c) => c === "frames").length === 1)
          events.emit("request");
      },
      waitForFunction: async () => void calls.push("waitForFunction"),
      waitForLoadState: async () => void calls.push("networkidle"),
    };
    const done = settleCapture(page, 5_000, inflight);
    await ticks(5);
    expect(calls).toEqual(["fonts", "waitForFunction", "decode", "frames", "idle"]);
    // Still waiting: the count is 1, so the frames have not run a second time.
    events.emit("requestfailed");
    await done;
    expect(calls).toEqual([
      "fonts",
      "waitForFunction",
      "decode",
      "frames",
      "idle",
      "frames",
      "idle",
    ]);
  });

  test("a request that starts during the idle wait makes it wait and run the frames and idle again", async () => {
    const events = eventPage();
    const inflight = trackInflight(events);
    const calls: string[] = [];
    const page: SettlePage = {
      evaluate: async (callback, arg) => {
        const step = evaluated(calls, callback, arg);
        calls.push(step);
        // The page goes idle, then starts its data fetch (a hydrated page's useQuery on mount).
        if (step === "idle" && calls.filter((c) => c === "idle").length === 1)
          events.emit("request");
      },
      waitForFunction: async () => {},
      waitForLoadState: async () => {},
    };
    const done = settleCapture(page, 5_000, inflight);
    await ticks(5);
    expect(calls).toEqual(["fonts", "decode", "frames", "idle"]);
    events.emit("requestfinished");
    await done;
    expect(calls).toEqual(["fonts", "decode", "frames", "idle", "frames", "idle"]);
  });

  test("a page that never goes idle fails at the timeout", async () => {
    const inflight = trackInflight(eventPage());
    const page: SettlePage = {
      evaluate: (_callback, arg) =>
        arg === undefined ? Promise.resolve() : new Promise<never>(() => {}),
      waitForFunction: async () => {},
      waitForLoadState: async () => {},
    };
    const started = Date.now();
    await expect(settleCapture(page, 40, inflight)).rejects.toThrow(/capture settle exceeded 40ms/);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("a request that started and finished inside the frames still makes it wait again", async () => {
    const events = eventPage();
    const inflight = trackInflight(events);
    let evaluates = 0;
    const page: SettlePage = {
      evaluate: async () => {
        // The third evaluate is the first frame pair (after the fonts and the image decode).
        if (++evaluates === 3) {
          events.emit("request");
          events.emit("requestfinished");
        }
      },
      waitForFunction: async () => {},
      waitForLoadState: async () => {},
    };
    await settleCapture(page, 5_000, inflight);
    // fonts, the decode, then the frames and the idle wait twice.
    expect(evaluates).toBe(6);
  });

  test("a request that never finishes fails at the timeout", async () => {
    const events = eventPage();
    const inflight = trackInflight(events);
    events.emit("request");
    const started = Date.now();
    await expect(settleCapture(recordingPage([]), 40, inflight)).rejects.toThrow(
      /capture settle exceeded 40ms/,
    );
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("trackInflight", () => {
  test("counts requests, finished and failed alike, and never goes below zero", () => {
    const events = eventPage();
    const inflight: Inflight = trackInflight(events);
    events.emit("request");
    events.emit("request");
    expect(inflight.count()).toBe(2);
    events.emit("requestfinished");
    events.emit("requestfailed");
    expect(inflight.count()).toBe(0);
    // A finish for a request made before the tracker attached.
    events.emit("requestfinished");
    expect(inflight.count()).toBe(0);
  });

  test("idle resolves when the last request ends", async () => {
    const events = eventPage();
    const inflight = trackInflight(events);
    events.emit("request");
    let idle = false;
    void inflight.idle().then(() => (idle = true));
    await tick();
    expect(idle).toBe(false);
    events.emit("requestfinished");
    await tick();
    expect(idle).toBe(true);
  });
});

describe("roomyShm", () => {
  test("answers without throwing", async () => {
    expect(typeof (await roomyShm())).toBe("boolean");
  });
});
