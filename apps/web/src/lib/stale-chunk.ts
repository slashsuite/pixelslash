const key = "pixelslash:chunk-reload";
let writes = 0;
let queued: { url: string; result: ReturnType<typeof Promise.withResolvers<boolean>> } | undefined;
let startedAt: number | undefined;
const cooldown = 30_000;

// Vite can resolve a cancelled import with undefined. Its route error should
// wait for the same outcome, including a storage refusal after a slow save.
export function pendingReload() {
  if (queued) return queued.result.promise;
  if (startedAt !== undefined && Date.now() - startedAt < cooldown) return Promise.resolve(true);
  return undefined;
}

function settled() {
  writes--;
  if (!writes && queued) {
    const { url, result } = queued;
    queued = undefined;
    result.resolve(reloadOnce(url));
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
    if (last !== null && Date.now() - Number(last) < cooldown) return false;
    if (writes) {
      if (queued) queued.url = url;
      else queued = { url, result: Promise.withResolvers<boolean>() };
      return true;
    }
    sessionStorage.setItem(key, String(Date.now()));
  } catch {
    return false;
  }
  startedAt = Date.now();
  window.location.assign(url);
  return true;
}

export function handlePreloadError(event: Event, pending: boolean, url: string) {
  if (!pending || !isStaleChunkError(event)) return;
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
