import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  handlePreloadError,
  holdReloads,
  pendingReload,
  isStaleChunkError,
  reloadOnce,
} from "./stale-chunk";

const url = "https://example.org/shot";
const assign = vi.fn();
beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("window", { location: { assign } });
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
  });
});
afterEach(() => {
  assign.mockClear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([
  "Failed to fetch dynamically imported module: https://example.org/old.js",
  "error loading dynamically imported module: https://example.org/old.js",
  "Importing a module script failed.",
  "Unable to preload CSS for /old.css",
])("recognises %s", (message) => {
  expect(isStaleChunkError(new TypeError(message))).toBe(true);
});
it("ignores unrelated loader errors", () => {
  expect(isStaleChunkError(new Error("Failed to fetch"))).toBe(false);
});
const event = () =>
  Object.assign(new Event("vite:preloadError", { cancelable: true }), {
    payload: new Error("missing"),
  });
it("only cancels a Vite preload failure during navigation when it reloads", () => {
  const hover = event();
  expect(isStaleChunkError(hover)).toBe(true);
  handlePreloadError(hover, false, url);
  expect(hover.defaultPrevented).toBe(false);
  expect(assign).not.toHaveBeenCalled();
  const nav = event();
  handlePreloadError(nav, true, url);
  expect(nav.defaultPrevented).toBe(true);
  expect(assign).toHaveBeenCalledWith(url);
  const again = event();
  handlePreloadError(again, true, url);
  expect(again.defaultPrevented).toBe(false);
});
it("limits reloads across URLs for 30 seconds", () => {
  vi.useFakeTimers();
  expect(reloadOnce(url)).toBe(true);
  vi.advanceTimersByTime(29999);
  expect(reloadOnce(url + "/next")).toBe(false);
  vi.advanceTimersByTime(1);
  expect(reloadOnce(url)).toBe(true);
  expect(assign).toHaveBeenCalledTimes(2);
});
it.each(["getItem", "setItem"] as const)("refuses reload if storage %s throws", (method) => {
  vi.spyOn(sessionStorage, method).mockImplementation(() => {
    throw new Error("denied");
  });
  expect(reloadOnce(url)).toBe(false);
  expect(assign).not.toHaveBeenCalled();
});
it("waits for all decisions, including rejected writes", async () => {
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  expect(holdReloads(first.promise)).toBe(first.promise);
  expect(reloadOnce(url)).toBe(true);
  void holdReloads(second.promise);
  first.resolve();
  await first.promise;
  expect(assign).not.toHaveBeenCalled();
  second.reject(new Error("refused"));
  await expect(second.promise).rejects.toThrow("refused");
  expect(assign).toHaveBeenCalledExactlyOnceWith(url);
});

it("releases the error page if storage fails after a queued save", async () => {
  const write = Promise.withResolvers<void>();
  void holdReloads(write.promise);
  expect(reloadOnce(url)).toBe(true);
  const outcome = pendingReload();
  vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
    throw new Error("full");
  });
  write.resolve();
  await expect(outcome).resolves.toBe(false);
  expect(assign).not.toHaveBeenCalled();
});
