import { describe, expect, test } from "vitest";
import { inOrder } from "../src/in-order.ts";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1));

describe("inOrder", () => {
  test("runs the items one at a time, in order", async () => {
    const events: string[] = [];
    const done = await inOrder(["a", "b", "c"], async (item, index) => {
      events.push(`start ${item}${index}`);
      await tick();
      events.push(`end ${item}${index}`);
      return true;
    });
    expect(done).toBe(true);
    expect(events).toEqual(["start a0", "end a0", "start b1", "end b1", "start c2", "end c2"]);
  });

  test("a step that resolves false stops the walk, and inOrder resolves false", async () => {
    const seen: number[] = [];
    const done = await inOrder([1, 2, 3, 4], async (item) => {
      seen.push(item);
      await tick();
      return item < 2;
    });
    expect(done).toBe(false);
    expect(seen).toEqual([1, 2]);
  });

  test("an empty list resolves true and steps nothing", async () => {
    let steps = 0;
    const done = await inOrder([], async () => {
      steps += 1;
      return true;
    });
    expect(done).toBe(true);
    expect(steps).toBe(0);
  });

  test("a rejecting step rejects inOrder and runs no later item", async () => {
    const seen: string[] = [];
    const walk = inOrder(["a", "b", "c"], async (item) => {
      seen.push(item);
      await tick();
      if (item === "b") throw new Error("step b failed");
      return true;
    });
    await expect(walk).rejects.toThrow("step b failed");
    expect(seen).toEqual(["a", "b"]);
  });

  test("a step that throws synchronously rejects inOrder and runs no later item", async () => {
    const seen: string[] = [];
    const walk = inOrder(["a", "b", "c"], (item) => {
      seen.push(item);
      if (item === "a") throw new Error("step a threw");
      return Promise.resolve(true);
    });
    await expect(walk).rejects.toThrow("step a threw");
    expect(seen).toEqual(["a"]);
  });
});
