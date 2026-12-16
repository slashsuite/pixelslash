import { checkBudget, limits, summarize } from "./comparison-budget";
import { expect, test } from "./fixtures";

test("nearest ranks include the tail without budgeting p95", () => {
  const result = summarize([2000, 1, 3, 2, 4, 5, 6, 7, 8, 1500]);
  expect(result).toEqual({ count: 10, p75: 8, p95: 2000 });
  expect(() => checkBudget("next", result)).not.toThrow();
  expect(() => summarize([1, 2])).toThrow(/ten valid/);
  expect(() => summarize([...Array<number>(10).fill(1), NaN])).toThrow(/ten valid/);
});

for (const [path, limit] of [
  ["direct", 1000],
  ["click", 1000],
  ["next", 300],
] as const) {
  test(`${path} rejects the exact limit and slow samples`, () => {
    expect(limits[path]).toBe(limit);
    const run = (ms: number) => checkBudget(path, summarize(Array<number>(10).fill(ms)));
    expect(() => run(limit - 0.1)).not.toThrow();
    expect(() => run(limit)).toThrow(`${path} p75`);
    expect(() => run(limit + 1)).toThrow(`${path} p75`);
  });
}
