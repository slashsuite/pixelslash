// Drain siblings before logging timings and propagate errors in loader order.
function value<T>(result: PromiseSettledResult<T>): T {
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

export async function readThree<A, B, C>(a: Promise<A>, b: Promise<B>, c: Promise<C>) {
  const [first, second, third] = await Promise.allSettled([a, b, c]);
  return [value(first), value(second), value(third)] as const;
}

export async function readPair<A, B>(a: Promise<A>, b: Promise<B>) {
  const [first, second] = await Promise.allSettled([a, b]);
  return [value(first), value(second)] as const;
}
