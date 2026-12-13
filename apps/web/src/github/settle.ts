/**
 * The most times one sync writes a thing GitHub shows (the commit status, the PR comment), a guard
 * rather than a budget. Two syncs of one commit can each read the state, then write in the other
 * order, so the older state lands last; each sync reads again after its write and writes again until
 * what it wrote is what it reads. A sync stops early only when the state keeps changing under it this
 * many times, and then each of those changes is a decision or a build whose own sync writes after it.
 */
const WRITES = 10;

/**
 * Write what `read` gives, then read again: a state that moved meanwhile is written again, at most
 * `WRITES` writes in all. Nothing to write (null) ends it. A state that did not move costs one
 * read after the write and no second write.
 */
export async function writeUntilSettled<T>(
  read: () => Promise<T | null>,
  write: (state: T) => Promise<unknown>,
  same: (a: T, b: T) => boolean,
): Promise<void> {
  const settle = async (state: T | null, writes: number): Promise<void> => {
    if (state === null || writes >= WRITES) return;
    await write(state);
    const now = await read();
    if (now !== null && same(now, state)) return;
    await settle(now, writes + 1);
  };
  await settle(await read(), 0);
}
