import type { BuildStatus } from "#/db/schema";

/** Why Reject and Accept do nothing right now, or null when they work. */
export type DecideBlock = { kind: "loading" | "not-reviewable" | "busy"; text: string };

/** What a build that takes no decisions says, in the bar and when a key or a click tries anyway. */
export function notReviewableText(status: BuildStatus): string {
  return `This build is ${status}; a new build is needed.`;
}

/** The text shown while the page has not hydrated: neutral, since it shows on every load for a moment. */
export const LOADING_TEXT = "Loading the page; Reject and Accept work once it is ready.";

/** The text a page that never hydrated shows, revealed by CSS alone (the `decide-stall` class). */
export const STALLED_TEXT = "The page did not finish loading; reload it.";

/**
 * The one reason a decision cannot be made now. A build that takes no decisions comes first: the
 * server knows it, so its reason is the same before and after hydration and the bar keeps its
 * height. Then hydration (before it, a click is lost), then a decision already in flight.
 */
export function decideBlock(input: {
  hydrated: boolean;
  reviewable: boolean;
  busy: boolean;
  status: BuildStatus;
}): DecideBlock | null {
  if (!input.reviewable) return { kind: "not-reviewable", text: notReviewableText(input.status) };
  if (!input.hydrated) return { kind: "loading", text: LOADING_TEXT };
  if (input.busy) return { kind: "busy", text: "Saving the decision." };
  return null;
}
