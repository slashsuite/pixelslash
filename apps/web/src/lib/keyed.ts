/**
 * Each item with a React key from `keyOf`. A key an earlier item already took gets `~2`, `~3` and
 * so on, so two equal items still get keys of their own, and the array index is never one.
 */
export function keyed<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
): { item: T; key: string }[] {
  const taken = new Set<string>();
  return items.map((item) => {
    const base = keyOf(item);
    let key = base;
    for (let n = 2; taken.has(key); n += 1) key = `${base}~${n}`;
    taken.add(key);
    return { item, key };
  });
}
