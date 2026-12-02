import { useSyncExternalStore } from "react";

/** Tailwind's `sm`: below it the snapshot page's bar keeps only the counter and the decision. */
const QUERY = "(min-width: 640px)";

function subscribe(onChange: () => void) {
  const media = matchMedia(QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

/**
 * True below `sm`, false from it, and null in the server render and while React hydrates: then a
 * part that differs renders both ways, each hidden by its own `sm:` class, so the first paint is
 * right on any screen. Once live, only the one that shows is in the page, so a test (or a screen
 * reader's find) sees one copy of each control and label.
 */
export function usePhone(): boolean | null {
  return useSyncExternalStore(
    subscribe,
    () => !matchMedia(QUERY).matches,
    () => null,
  );
}
