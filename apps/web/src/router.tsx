import { ErrorPage, type LinkAdapterProps, LinkProvider, NotFound } from "@slashsuite/ui-react";
import {
  createRouter as createTanStackRouter,
  type ErrorComponentProps,
  Link,
  useRouter,
} from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { Page } from "#/components/ui";
import { reportBrowserError } from "#/lib/sentry-browser";
import {
  handlePreloadError,
  isStaleChunkError,
  reloadOnce,
  pendingReload,
} from "#/lib/stale-chunk";
import { routeTree } from "./routeTree.gen";

const SERVER_ONLY = /^\/(auth|api|images)\//;

/**
 * Every ui-react link takes a plain `href` and is drawn here, through the router's `<Link>` (the
 * `href` wins over `to="."`). A link marked `data-in-place` (a tab that only changes the search)
 * replaces the history entry and keeps the scroll, as the tabs always did.
 */
function RouterLink(props: LinkAdapterProps) {
  // A server route (sign-in, the API, a signed image, a download) has no page to render: the
  // browser loads it, not the router.
  if ("download" in props || SERVER_ONLY.test(props.href)) return <a {...props} />;
  const inPlace = "data-in-place" in props;
  return <Link to="." {...props} {...(inPlace ? { replace: true, resetScroll: false } : {})} />;
}

function Links({ children }: { children: ReactNode }) {
  return <LinkProvider link={RouterLink}>{children}</LinkProvider>;
}

/** The page a route's error lands on: also reported to Sentry, when this deployment has a DSN (PS-227). */
function RouteError({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const stale = isStaleChunkError(error);
  const [failed, setFailed] = useState<unknown>();
  useEffect(() => {
    if (!stale && !pendingReload()) {
      reportBrowserError(error);
      return;
    }
    if (!pendingReload() && stale) reloadOnce(target(router));
    const outcome = pendingReload() ?? Promise.resolve(false);
    void outcome.then((reloading) => {
      if (reloading) return;
      reportBrowserError(error);
      setFailed(error);
    });
  }, [error, router, stale]);
  if ((pendingReload() || stale) && failed !== error) return null;
  return (
    <Page>
      <ErrorPage onRetry={reset} />
    </Page>
  );
}

function target(router: { latestLocation: { href: string } }) {
  return new URL(router.latestLocation.href, window.location.origin).href;
}

let preloadListener: ((event: Event) => void) | undefined;

export function getRouter() {
  // The router asks this before it restores or resets the window on a render. The document load's
  // restore runs after hydration and would undo a scroll made before it, so that one render keeps a
  // page that has already moved. On the server the answer stays yes, to keep the early restore script.
  let documentLoad = true;
  const restoreScroll = () => {
    if (typeof window === "undefined" || !documentLoad) return true;
    documentLoad = false;
    return window.scrollY === 0;
  };
  const router = createTanStackRouter({
    routeTree,
    scrollRestoration: restoreScroll,
    defaultPreload: "intent",
    defaultPreloadStaleTime: 0,
    defaultNotFoundComponent: () => (
      <Page>
        <NotFound />
      </Page>
    ),
    defaultErrorComponent: RouteError,
    InnerWrap: Links,
  });

  if (typeof window !== "undefined") {
    if (preloadListener) window.removeEventListener("vite:preloadError", preloadListener);
    preloadListener = (event) =>
      handlePreloadError(event, router.state.status === "pending", target(router));
    window.addEventListener("vite:preloadError", preloadListener);
  }
  return router;
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
