import { useSyncExternalStore } from "react";

/**
 * Tailwind's `sm`, in its own unit: a media query's rem is the browser's default font size, so a
 * reader who sets a larger one gets `sm` wider than 640px, and this has to agree with the classes.
 * Below it the snapshot page's bar keeps only the counter and the decision.
 */
export const PHONE_QUERY = "(min-width: 40rem)";

function subscribe(onChange: () => void) {
  const media = matchMedia(PHONE_QUERY);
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
    () => !matchMedia(PHONE_QUERY).matches,
    () => null,
  );
}
