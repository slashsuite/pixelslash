/**
 * The router's `scrollRestoration` option, as a function the router asks on every render.
 *
 * On a document load the router restores the window to the scroll it cached for that history
 * entry, or to the top. That runs once the app has hydrated, which on a slow device is well
 * after the page is visible: a reviewer may have scrolled by then, and the browser may already
 * have put the page back where it was. Moving the page then throws that scroll away, and lets
 * `OpenOnChange` read a page that has not moved and jump to the first change. So the first
 * render keeps a page that has already moved; every later render (an in-app navigation)
 * restores or resets as before. On the server the answer stays yes, so the page still ships
 * the router's early restore script.
 */
export function keepMovedDocumentScroll(scrollY: () => number | undefined): () => boolean {
  let documentLoad = true;
  return () => {
    const y = scrollY();
    if (y === undefined) return true;
    if (!documentLoad) return true;
    documentLoad = false;
    return y === 0;
  };
}
