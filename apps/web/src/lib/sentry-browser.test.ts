// @vitest-environment happy-dom
import { must } from "#/test/must";
import { expect, test, vi } from "vitest";
import { scrubEvent } from "@slashsuite/pixelslash-engine/sentry-scrub";
import { startBrowserSentry, startNextShotSpan } from "./sentry-browser";

type Options = {
  tracePropagationTargets: RegExp[];
  beforeSendSpan: (span: object) => object;
  beforeSendTransaction: (event: object) => object;
};
const sdk = vi.hoisted(() => ({
  withStaticSpan: (callback: unknown) => callback,
  init: vi.fn<(options: Options) => void>(),
  browserTracingIntegration: () => "tracing",
  startInactiveSpan: vi.fn(),
}));
vi.mock("@sentry/react", () => sdk);

test("browser tracing stays dormant until loaded and keeps error privacy settings", async () => {
  startBrowserSentry({ dsn: "test", release: "test", environment: "test" });
  startNextShotSpan(false)("ok", 0);
  expect(sdk.startInactiveSpan).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(sdk.init).toHaveBeenCalledOnce());
  const options = must(sdk.init.mock.calls[0]?.[0]);
  expect(options).toMatchObject({
    integrations: ["tracing"],
    traceLifecycle: "static",
    tracesSampleRate: 1,
    maxBreadcrumbs: 0,
    beforeSend: scrubEvent,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
    },
  });
  const origin = window.location.origin;
  expect(options.tracePropagationTargets).toHaveLength(1);
  expect(origin + "/api").toMatch(must(options.tracePropagationTargets[0]));
  expect(origin + ".example.org/api").not.toMatch(must(options.tracePropagationTargets[0]));
  const query = "exp=123&sig=secret";
  const url = "https://example.org/image?" + query + "#private";
  const span = () => ({
    name: url,
    description: "GET " + url,
    data: {
      url,
      "http.query": query,
      "url.query": query,
      "url.fragment": query,
      "http.fragment": query,
      "request.query_string": query,
    },
  });
  const clean = {
    name: "https://example.org/image",
    description: "GET https://example.org/image",
    data: { url: "https://example.org/image" },
  };
  const interaction = { description: "body > button#next" };
  expect(options.beforeSendSpan({ ...interaction })).toEqual(interaction);
  expect(options.beforeSendSpan(span())).toEqual(clean);
  expect(
    options.beforeSendTransaction({ transaction: url, spans: [span()], user: { id: 1 } }),
  ).toEqual({ transaction: clean.name, spans: [clean] });
});
