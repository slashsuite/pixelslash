import { getRouteApi, type MakeRouteMatchUnion, useRouter } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useRef } from "react";
import { basesOf, chosenBase } from "./viewer-bases";
import { formatNumber, formatPercent } from "./format";
import { startNextShotSpan } from "./sentry-browser";
import { shotLocation, useWalk } from "./use-walk";

export const SHOT_PRELOAD_MS = 15_000;

const snapshotRoute = "/projects/$projectId/builds/$buildId_/snapshots/$snapshotId";
const root = getRouteApi("__root__");

function allowed() {
  const browser: Navigator & { connection?: { saveData?: boolean } } = navigator;
  return document.visibilityState === "visible" && !browser.connection?.saveData;
}

/** Only a mounted viewer can start a walk. A preloaded loader never mounts one. */
export function useNextShotPrefetch(
  projectId: string,
  buildId: string,
  current: string,
  { nextId, enabled, overlay }: { nextId: string | null; enabled: boolean; overlay: boolean },
) {
  const viewer = useRef<HTMLDivElement>(null);
  const router = useRouter();
  const warm = useRef<() => boolean>(() => false);
  const next = enabled ? nextId : null;
  const walk = useWalk(projectId, buildId);
  useDestination(viewer, shotLocation(projectId, buildId, current));
  usePreload(viewer, warm, shotLocation(projectId, buildId, current), next);
  return {
    viewer,
    go: (id: string | null) => {
      if (id && id === nextId) {
        traceNext(
          router,
          router.buildLocation(shotLocation(projectId, buildId, id)).pathname,
          !overlay && warm.current(),
        );
      }
      walk(id);
    },
  };
}

// One browser walk at a time, including advances across builds that remount the viewer.
type Move = {
  path: string;
  count: number;
  finish: (status: "ok" | "internal_error" | "cancelled") => void;
};
let pending: Move | undefined;

export function traceNext(router: ReturnType<typeof useRouter>, path: string, prefetched: boolean) {
  pending?.finish("cancelled");
  const end = startNextShotSpan(prefetched);
  const cancel = () => move.finish("cancelled");
  const unsubscribe = router.subscribe("onBeforeLoad", ({ toLocation }) => {
    if (toLocation.pathname !== path) cancel();
  });
  const move: Move = {
    path,
    count: 0,
    finish(status) {
      if (pending !== move) return;
      pending = undefined;
      unsubscribe();
      window.removeEventListener("pagehide", cancel);
      end(status, move.count);
    },
  };
  pending = move;
  window.addEventListener("pagehide", cancel);
}

function useDestination(
  viewer: React.RefObject<HTMLDivElement | null>,
  location: ReturnType<typeof shotLocation>,
) {
  const router = useRouter();
  const { projectId, buildId, snapshotId: current } = location.params;
  useLayoutEffect(() => {
    const move = pending;
    if (
      !move ||
      move.path !== router.buildLocation(shotLocation(projectId, buildId, current)).pathname
    )
      return undefined;
    const images = Array.from(viewer.current?.querySelectorAll("img") ?? []);
    move.count = images.length;
    if (!images.length) move.finish("ok");
    else
      void Promise.all(images.map((image) => image.decode())).then(
        () => move.finish("ok"),
        () => move.finish("internal_error"),
      );
    return () => move.finish("cancelled");
  }, [viewer, router, projectId, buildId, current]);
}

function usePreload(
  viewer: React.RefObject<HTMLDivElement | null>,
  warm: React.RefObject<() => boolean>,
  location: ReturnType<typeof shotLocation>,
  next: string | null,
) {
  const router = useRouter();
  const { projectId, buildId, snapshotId: current } = location.params;
  const login = root.useLoaderData()?.viewer?.login;
  useEffect(() => {
    const node = viewer.current;
    if (
      !node ||
      !login ||
      !next ||
      next === current ||
      !/^[\w-]+$/.test(next) ||
      !allowed() ||
      typeof window.requestIdleCallback !== "function"
    )
      return undefined;
    const images = Array.from(node.querySelectorAll("img"));
    if (!images.length) return undefined;
    const sources = images.map((image) => image.src);
    const target = shotLocation(projectId, buildId, next);
    const path = router.buildLocation(target).pathname;
    let stopped = false;
    let idle: number | undefined;
    const prefetched: HTMLImageElement[] = [];
    function stop() {
      for (const image of prefetched) image.removeAttribute("src");
      stopped = true;
      if (idle !== undefined) window.cancelIdleCallback(idle);
      router.clearCache({
        filter: (match) => match.pathname === path && (match.preload || match.status === "pending"),
      });
    }
    const unsubscribe = router.subscribe("onBeforeLoad", ({ toLocation }) => {
      if (toLocation.pathname !== path) stop();
      else {
        stopped = true;
        // GC runs at commit, too late to prevent an expired preload flashing on screen.
        // Leave in-flight work and normal history entries to the router.
        router.clearCache({
          filter: (match) =>
            match.pathname === path &&
            match.status === "success" &&
            (match.invalid || (match.preload && Date.now() - match.updatedAt >= SHOT_PRELOAD_MS)),
        });
      }
    });
    window.addEventListener("pagehide", stop);
    void Promise.all(images.map((image) => image.decode())).then(
      () => {
        if (stopped) return;
        idle = window.requestIdleCallback(() => {
          if (stopped || !allowed() || router.state.isLoading || !node.isConnected) return;
          if (!sameImages(node, images, sources)) return;
          void router.preloadRoute(target).then(async (matches) => {
            const match = matches?.find(
              (entry): entry is SnapshotMatch =>
                entry.pathname === path && entry.routeId === snapshotRoute,
            );
            if (stopped || !allowed() || match?.status !== "success") return;
            if (!(await decodeDefaultPanes(match, prefetched)) || stopped) return;
            warm.current = () => !stopped && stillCached(router, match.id, match.updatedAt);
          });
        });
      },
      () => {
        /* A broken or replaced image leaves navigation cold. */
      },
    );
    return () => {
      unsubscribe();
      window.removeEventListener("pagehide", stop);
      stop();
    };
  }, [viewer, warm, router, projectId, buildId, current, next, login]);
}

function sameImages(node: HTMLDivElement, images: HTMLImageElement[], sources: string[]) {
  const active = node.querySelectorAll("img");
  return (
    active.length === images.length &&
    images.every((image, i) => active[i] === image && image.src === sources[i])
  );
}

type SnapshotMatch = Extract<MakeRouteMatchUnion, { routeId: typeof snapshotRoute }>;

async function decodeDefaultPanes(match: SnapshotMatch, prefetched: HTMLImageElement[]) {
  if (!match.loaderData) return false;
  const { build, baselineBuild, snapshot, images } = match.loaderData;
  const bases = basesOf(
    { branch: build.branch, baselineBuild, snapshot, images },
    { number: formatNumber, percent: formatPercent },
  );
  for (const src of new Set([chosenBase(bases, null).mainUrl, images.branch])) {
    if (!src) continue;
    const image = new Image();
    image.src = src;
    prefetched.push(image);
  }
  try {
    await Promise.all(prefetched.map((image) => image.decode()));
    return prefetched.length > 0;
  } catch {
    // A failed or cancelled download leaves Next cold.
    return false;
  }
}

// The router invalidates the cached copy, not the match returned by preloadRoute.
// Its public cache filter can inspect that copy without evicting anything.
function stillCached(router: ReturnType<typeof useRouter>, id: string, updatedAt: number) {
  let found = false;
  router.clearCache({
    filter: (match) => {
      if (
        match.id === id &&
        match.updatedAt === updatedAt &&
        match.status === "success" &&
        !match.invalid
      )
        found = true;
      return false;
    },
  });
  return found && Date.now() - updatedAt < SHOT_PRELOAD_MS;
}
