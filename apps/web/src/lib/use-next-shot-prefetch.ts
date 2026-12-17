import { getRouteApi, useRouter } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { shotLocation } from "./use-walk";

export const SHOT_PRELOAD_MS = 15_000;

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
  next: string | null,
) {
  const viewer = useRef<HTMLDivElement>(null);
  const router = useRouter();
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
    function stop() {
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
          const active = node.querySelectorAll("img");
          if (
            active.length !== images.length ||
            images.some((image, i) => active[i] !== image || image.src !== sources[i])
          )
            return;
          void router.preloadRoute(target);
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
  }, [router, projectId, buildId, current, next, login]);
  return viewer;
}
