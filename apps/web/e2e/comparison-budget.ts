export const limits = { direct: 1000, click: 1000, next: 300 };
export type Journey = keyof typeof limits;

export function summarize(samples: readonly number[]) {
  if (samples.length < 10 || samples.some((ms) => !Number.isFinite(ms) || ms < 0)) {
    throw new Error("Expected at least ten valid comparison timings");
  }
  const sorted = samples.toSorted((a, b) => a - b);
  const rank = (p: number) => sorted[Math.ceil(sorted.length * p) - 1]!;
  return { count: sorted.length, p75: rank(0.75), p95: rank(0.95) };
}

export function checkBudget(path: Journey, result: ReturnType<typeof summarize>) {
  if (result.p75 >= limits[path]) {
    throw new Error(`${path} p75 ${result.p75} ms must be below ${limits[path]} ms`);
  }
}
