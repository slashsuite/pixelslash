import { useElementScrollRestoration, useRouter } from "@tanstack/react-router";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Mode } from "#/components/snapshot-controls";
import type { Scale } from "#/components/snapshot-frame";
import { useHydrated } from "#/lib/use-hydrated";

/** How far under the sticky header, bar and pane label the change's top lands. */
const MARGIN = 16;

/** What the reviewer does to move or change the page: after any of these, the page is theirs. */
const REVIEWER_INPUT = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

/** Whether the image a change box is drawn over has loaded, and so laid the box out. */
function laidOut(box: Element): boolean {
  const img = box.closest("figure")?.querySelector("img");
  return img !== null && img !== undefined && img.complete && img.naturalWidth > 0;
}

/**
 * Where the sticky things above a pane end once the page scrolls: the pane label sticks under the
 * app header and the snapshot bar (its `top`), and is its own height tall.
 */
function clearLine(box: Element): number {
  const label = box.closest("figure")?.querySelector<HTMLElement>('[data-testid="pane-label"]');
  if (!label) return 0;
  const top = Number.parseFloat(getComputedStyle(label).top) || 0;
  return top + label.offsetHeight;
}

/**
 * How far to scroll the window to bring the topmost change box in `root` into view: 0 when it is
 * wholly on screen below the sticky things already, null while no box is drawn yet or a pane holding
 * one has not loaded.
 */
function scrollToFirstChange(root: HTMLElement): number | null {
  const boxes = [...root.querySelectorAll('rect[data-kind="change"]')];
  if (boxes.length === 0 || !boxes.every(laidOut)) return null;
  const first = boxes
    .map((box) => ({ box, rect: box.getBoundingClientRect() }))
    .reduce((a, b) => (b.rect.top < a.rect.top ? b : a));
  const clear = clearLine(first.box);
  const { top, bottom } = first.rect;
  if (top >= clear && bottom <= window.innerHeight) return 0;
  return top - clear - MARGIN;
}

// A refreshed pair of pictures can still be loading when a reload cancels them.
// By pagehide the page can be too short to scroll and the router saves zero.
// Keep one earlier position in this tab, only for the same history entry.
const RELOAD_SCROLL = "pixelslash:review-scroll";

function reloadScroll(key: string | undefined) {
  if (typeof window === "undefined" || !key) return undefined;
  try {
    const [entry, position] = sessionStorage.getItem(RELOAD_SCROLL)?.split(":") ?? [];
    const y = Number(position);
    if (entry === key && Number.isFinite(y) && y > 0) return y;
  } catch {
    // Session storage can be disabled.
  }
  return undefined;
}

function useDocumentScroll(documentLoad: boolean, router: ReturnType<typeof useRouter>) {
  const saved = useElementScrollRestoration({ getElement: () => window });
  const [restoreY] = useState(() =>
    documentLoad ? saved?.scrollY || reloadScroll(router.latestLocation.state.key) : undefined,
  );
  useEffect(() => {
    const rememberScroll = () => {
      try {
        // During navigation the address can already name the next shot while
        // the previous one is still on screen. Save for the one on screen.
        const key = router.state.resolvedLocation?.state.key;
        if (key) sessionStorage.setItem(RELOAD_SCROLL, `${key}:${window.scrollY}`);
      } catch {
        // The router can still restore without this fallback.
      }
    };
    window.addEventListener("beforeunload", rememberScroll);
    return () => window.removeEventListener("beforeunload", rememberScroll);
  }, [router]);
  return restoreY;
}

/** A page already scrolled, by the reviewer or by a restore; a hash's own scroll does not count. */
const alreadyMoved = () => window.scrollY > 0 && window.location.hash === "";

/**
 * Scrolls the window once so the shot's first change is in view, for a tall shot whose change sits
 * below the first screen. It waits for the image under each change box to load (the boxes are
 * placed in percent of it) and the boxes to be drawn, then, when the topmost is not wholly on
 * screen below the sticky header, bar and pane label, scrolls its top to just under them. A shot
 * with no change, or whose first change is already on screen, stays where it opened. Only at Fit,
 * side by side: a scale or mode change, or the reviewer's own wheel, touch, key or click, before it
 * runs means it never does. Nor does it on a page that opens scrolled: a reload, a back navigation, a
 * scroll before hydration. Rendered keyed by the shot, so it runs once per shot opened.
 */
export function OpenOnChange({
  root,
  changed,
  mode,
  scale,
}: {
  root: RefObject<HTMLElement | null>;
  /** The pair on screen has a measured change: without one no box is drawn, so none is waited for. */
  changed: boolean;
  mode: Mode;
  scale: Scale;
}) {
  // Off Fit, side by side, the reviewer chose how to look: leave the page be, even if they come back.
  const active = mode === "side" && scale === "fit";
  const done = useRef(false);
  const router = useRouter();
  // Not hydrated on the first render: this is a document load, not an in-app navigation.
  const hydrated = useHydrated();
  const [documentLoad] = useState(!hydrated);
  const restoreY = useDocumentScroll(documentLoad, router);
  const [placed, setPlaced] = useState(false);
  // A document load is where it opens by now. An in-app navigation still has the last page's scroll
  // until the router resets or restores it, in an `onRendered` listener added before this one. A
  // layout effect, because the event can fire before passive effects run.
  useLayoutEffect(() => {
    const place = () => {
      if (alreadyMoved()) done.current = true;
      setPlaced(true);
    };
    if (documentLoad) {
      place();
      return undefined;
    }
    const unsubscribe = router.subscribe("onRendered", () => {
      unsubscribe();
      place();
    });
    return unsubscribe;
  }, [router, documentLoad]);
  useEffect(() => {
    const viewer = root.current;
    if (!active) done.current = true;
    if (!viewer || done.current) return undefined;
    const drawn = new MutationObserver(() => tryScroll());
    const listening = new AbortController();
    const unwatch = () => {
      listening.abort();
      drawn.disconnect();
    };
    const stop = () => {
      done.current = true;
      unwatch();
    };
    const tryScroll = () => {
      const by = scrollToFirstChange(viewer);
      if (by === null) return;
      stop();
      // On reload the router can restore before the pictures give the page any scroll
      // range. Once they load, keep a late scroll or finish the restore before auto-opening.
      // Focus can enter the viewer even before hydration. Leave that control in
      // view when a picture loads. The sticky shot bar is outside the viewer.
      if (alreadyMoved() || viewer.contains(document.activeElement)) return;
      if (restoreY && !window.location.hash) {
        window.scrollTo({ top: restoreY, behavior: "instant" });
        return;
      }
      if (by !== 0) window.scrollTo({ top: window.scrollY + by, behavior: "instant" });
    };
    const { signal } = listening;
    for (const name of REVIEWER_INPUT)
      window.addEventListener(name, stop, { passive: true, signal });
    // The reviewer's input counts from the start, also on a pair with no change: the next pair may have one.
    if (!placed || !changed) return unwatch;
    // A box is laid out once its image loads, and may be drawn a render later: watch for both. An
    // image's load does not bubble; the capture phase sees it on the way down.
    viewer.addEventListener("load", tryScroll, { capture: true, signal });
    drawn.observe(viewer, { childList: true, subtree: true });
    tryScroll();
    return unwatch;
  }, [root, active, placed, changed, restoreY]);
  return null;
}
