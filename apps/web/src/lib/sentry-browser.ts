import type { SentryConfig } from "#/server/sentry-config";

type SentryReact = typeof import("@sentry/react");

/** Set once reporting has been started; stays null in a deployment with no DSN. */
let loaded: Promise<SentryReact | null> | null = null;

/**
 * Start reporting the review app's browser errors (PS-227), with the release and environment the
 * server was given, so one deploy reports as one release. The SDK is imported here and nowhere
 * else, so it is a chunk of its own that a page with no DSN never fetches. No session
 * replay, no breadcrumbs, and the same `scrubEvent` as the server and the CLI: no cookie, body,
 * token or image data leaves with an error. Safe to call twice; the second call changes nothing.
 */
export function startBrowserSentry(config: SentryConfig | null): void {
  if (!config || loaded) return;
  loaded = Promise.all([
    import("@sentry/react"),
    import("@slashsuite/pixelslash-engine/sentry-scrub"),
  ])
    .then(([Sentry, { scrubEvent }]) => {
      Sentry.init({
        dsn: config.dsn,
        release: config.release,
        environment: config.environment,
        dataCollection: {
          userInfo: false,
          cookies: false,
          httpHeaders: false,
          httpBodies: [],
          urlQueryParams: false,
        },
        integrations: [Sentry.browserTracingIntegration()],
        tracesSampleRate: 1,
        tracePropagationTargets: [
          new RegExp("^" + window.location.origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/"),
        ],
        // Streaming ignores beforeSendTransaction and maps cancelled to ok.
        traceLifecycle: "static",
        beforeSendSpan: Sentry.withStaticSpan((span) => scrubEvent(stripQueries(span))),
        beforeSendTransaction: (event) => scrubEvent(stripQueries(event)),
        maxBreadcrumbs: 0,
        beforeSend: scrubEvent,
      });
      sdk = Sentry;
      return Sentry;
    })
    // A failed chunk load is not worth a second error: the page works without a reporter.
    .catch(() => null);
}

/** Report an error a route's error component caught; a no-op until (and unless) reporting started. */
export function reportBrowserError(error: unknown): void {
  void loaded?.then((Sentry) => Sentry?.captureException(error));
}

let sdk: SentryReact | undefined;

// Resource descriptions, nested trace contexts and standalone attributes can all
// contain signed URLs. Structured fields can omit the leading question mark.
function stripQueries<T extends object>(value: T): T {
  for (const [key, item] of Object.entries(value)) {
    if (/^(?:(?:http|url)\.(?:query|fragment)|request\.query_string|query_string)$/i.test(key)) {
      Reflect.deleteProperty(value, key);
    } else if (typeof item === "string") {
      // Keep CSS selectors such as button#next in interaction descriptions.
      if (item.includes("/") || item.includes("?") || /url|uri/i.test(key)) {
        Reflect.set(value, key, item.replace(/[?#]\S*/g, ""));
      }
    } else if (item && typeof item === "object") {
      stripQueries(item);
    }
  }
  return value;
}

export function startNextShotSpan(prefetched: boolean) {
  const span = sdk?.startInactiveSpan({
    name: "review next",
    op: "ui.review.next",
    parentSpan: null,
    attributes: { prefetched },
  });
  return (status: "ok" | "internal_error" | "cancelled", count: number) => {
    span?.setAttribute("image_count", count);
    span?.setStatus(status === "ok" ? { code: 1 } : { code: 2, message: status });
    span?.end();
  };
}
