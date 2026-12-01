/**
 * Runs `step` on each item in turn, one at a time, the next only once the last has settled. A step that
 * resolves `false` stops the walk there. Resolves `true` when every item was stepped, `false` when one stopped it.
 *
 * It is the sequential loop for code where order matters (a lock, a budget, a cap, one browser page, a
 * retry), written as recursion so no `await` sits inside a loop.
 */
export function inOrder<T>(
  items: readonly T[],
  step: (item: T, index: number) => Promise<boolean>,
): Promise<boolean> {
  return walk(items.entries(), step);
}

async function walk<T>(
  entries: Iterator<[number, T]>,
  step: (item: T, index: number) => Promise<boolean>,
): Promise<boolean> {
  const next = entries.next();
  if (next.done === true) return true;
  const [index, item] = next.value;
  if (!(await step(item, index))) return false;
  return walk(entries, step);
}
