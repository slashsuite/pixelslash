import type { Committing, Decided } from "./review";

/** Told the decided build's id once its decision's write has committed (`Committing`). */
export type OnCommitted = NonNullable<Committing["onCommitted"]>;

/** Brings the builds' commit statuses up to their state; `syncChecks` in the app. */
export type SyncChecks = (buildIds: string[]) => Promise<void>;

/**
 * Run a decision, then sync the builds it moved, also when a step after its committed write throws:
 * a saved decision with no new commit status leaves the PR check pending on a build that has moved.
 * Then only the decided build is synced (what `onCommitted` was told); builds the decision moved
 * besides it sync on their next decision. A refusal before the write commits syncs nothing.
 * The decision's error, if any, still reaches the caller.
 */
export async function decideThenSync<T extends Decided>(
  sync: SyncChecks,
  decide: (onCommitted: OnCommitted) => Promise<T>,
): Promise<T> {
  let committed: string[] = [];
  let decided: T | undefined;
  try {
    decided = await decide((buildIds) => {
      committed = buildIds;
    });
    return decided;
  } finally {
    const buildIds = decided?.buildIds ?? committed;
    if (buildIds.length > 0) await sync(buildIds);
  }
}
