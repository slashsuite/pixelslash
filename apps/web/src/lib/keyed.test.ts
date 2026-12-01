import { describe, expect, test } from "vitest";
import { keyed } from "./keyed";

describe("keyed", () => {
  test("keys each item by keyOf, in order", () => {
    expect(keyed(["a", "b"], (s) => s)).toEqual([
      { item: "a", key: "a" },
      { item: "b", key: "b" },
    ]);
  });

  test("a repeated key gets ~2, ~3, never the index", () => {
    const keys = keyed(["x", "y", "x", "x"], (s) => s).map((k) => k.key);
    expect(keys).toEqual(["x", "y", "x~2", "x~3"]);
  });

  test("a suffix another item already has as its own key is skipped", () => {
    const keys = keyed(["a~2", "a", "a"], (s) => s).map((k) => k.key);
    expect(keys).toEqual(["a~2", "a", "a~3"]);
  });

  test("no items, no keys", () => {
    expect(keyed([], String)).toEqual([]);
  });
});
