import { useEffect, useLayoutEffect, useRef } from "react";

/** A keystroke typed into a control belongs to that control, not to the review walk. */
function isTyping(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    target.closest("input, textarea, select, [contenteditable]") !== null
  );
}

export type ReviewKeyAction = "next" | "previous" | "accepted" | "rejected" | "help" | "blocked";

/**
 * j/k walk whatever the build's state; a/r decide a shot, so they need `canDecide`, and without it
 * they are "blocked": the page says why instead of doing nothing. `?` lists them.
 */
export function reviewKeyAction(key: string, canDecide: boolean): ReviewKeyAction | null {
  if (key === "?") return "help";
  if (key === "j") return "next";
  if (key === "k") return "previous";
  if (key !== "a" && key !== "r") return null;
  if (!canDecide) return "blocked";
  return key === "a" ? "accepted" : "rejected";
}

type KeyOptions = Parameters<typeof useReviewKeys>[0];

/** Does what a key's action says, with the options of the shot on screen. */
function run(action: ReviewKeyAction, opts: KeyOptions): void {
  if (action === "next") opts.go(opts.nextId);
  else if (action === "previous") opts.go(opts.previousId);
  else if (action === "help") opts.help();
  else if (action === "blocked") opts.blocked?.();
  else opts.decide(action);
}

/**
 * j/k walk the build in its review order, a/r decide the shot on screen, `?` opens the shortcut
 * list. A modified key belongs to the browser. While that list is open no key walks or decides,
 * wherever focus is: the browser closes it on Esc.
 *
 * The listener is bound once and reads the latest options from a ref that a layout effect
 * refreshes in the commit itself. A listener that was re-bound by a passive effect would, for the
 * gap between a navigation's paint and that effect, still hold the shot just left: a key typed in
 * the gap would decide or walk from the wrong shot.
 */
export function useReviewKeys(opts: {
  canDecide: boolean;
  nextId: string | null;
  previousId: string | null;
  go: (id: string | null) => void;
  decide: (state: "accepted" | "rejected") => void;
  help: () => void;
  helpOpen: boolean;
  /** Called for a or r while deciding is blocked, so the page can say why instead of doing nothing. */
  blocked?: () => void;
}) {
  const latest = useRef(opts);
  useLayoutEffect(() => {
    latest.current = opts;
  });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const { canDecide, helpOpen } = latest.current;
      const modified = event.metaKey || event.ctrlKey || event.altKey;
      if (helpOpen || modified || isTyping(event.target)) return;
      const action = reviewKeyAction(event.key, canDecide);
      if (action) run(action, latest.current);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
