const key = "pixelslash:chunk-reload";
let reloading = false;

export function reloadPending() {
  return reloading || queued !== undefined;
}

let writes = 0;
let queued: string | undefined;

function settled() {
  writes--;
  if (!writes && queued) {
    const url = queued;
    queued = undefined;
    reloadOnce(url);
  }
}

export function holdReloads<T>(write: Promise<T>): Promise<T> {
  writes++;
  void write.then(settled, settled);
  return write;
}

export function isStaleChunkError(error: unknown) {
  if (error instanceof Event && error.type === "vite:preloadError") return true;
  return (
    error instanceof Error &&
    /^(Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS for )/.test(
      error.message,
    )
  );
}

export function reloadOnce(url: string) {
  try {
    const last = sessionStorage.getItem(key);
    if (last !== null && Date.now() - Number(last) < 30_000) return false;
    if (writes) {
      queued = url;
      return true;
    }
    sessionStorage.setItem(key, String(Date.now()));
  } catch {
    return false;
  }
  reloading = true;
  window.location.assign(url);
  return true;
}

export function handlePreloadError(event: Event, pending: boolean, url: string) {
  if (!pending) return;
  // lazyRouteComponent otherwise reloads independently on render, including
  // hydration of the replacement document where the router is already idle.
  if ("payload" in event && event.payload instanceof Error && isStaleChunkError(event.payload)) {
    try {
      sessionStorage.setItem(`tanstack_router_reload:${event.payload.message}`, "1");
    } catch {
      return;
    }
  }
  if (reloadOnce(url)) event.preventDefault();
}
