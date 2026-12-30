import type { Browser, BrowserContext, Page, Response } from "playwright";
import { type Inflight, keepNativeRaf, settleCapture, trackInflight } from "./capture.ts";
import type { Route, Stabilise, Variant } from "./config.ts";
import type { Action } from "./config-actions.ts";
import type { Session } from "./setup.ts";
import { CaptureError } from "./errors.ts";
import type { CaptureSteps, SettleSteps } from "./timings.ts";
import { awaitStory } from "./storybook.ts";
import { inOrder } from "./in-order.ts";
import { settleNavigation } from "./capture.ts";

/** `storyMs` is the Storybook render wait, which is inside `settleMs`; absent on a route that is not a story. */
export type Opened = {
  navigateMs: number;
  settleMs: number;
  settle: SettleSteps;
  storyMs?: number;
};

export class StoryDocumentError extends CaptureError {}

// A static rebuild can briefly remove the iframe. Redirects may lead to unrelated 404s.
function navigate(page: Page, url: string, route: Route, deadline: number) {
  const delays = [250, 750];
  async function attempt(timeout?: number): Promise<Response | null> {
    const response = await page
      .goto(url, {
        waitUntil: "domcontentloaded",
        ...(timeout !== undefined && { timeout }),
      })
      .catch((error: unknown) => {
        // Only a retry has an explicit timeout. Its expiry exhausts the original 404 budget.
        if (timeout !== undefined && error instanceof Error && error.name === "TimeoutError")
          throw new StoryDocumentError(
            `capture failed for ${url}: HTTP 404 for story ${route.name}. The iframe retry timed out.`,
            { cause: error },
          );
        throw error;
      });
    if (!route.storybook || response?.status() !== 404 || response.request().redirectedFrom())
      return response;

    const delay = delays.shift();
    if (delay !== undefined && performance.now() + delay < deadline) {
      await Bun.sleep(delay);
      const remaining = Math.floor(deadline - performance.now());
      if (remaining > 0) return attempt(remaining);
    }
    throw new StoryDocumentError(
      `capture failed for ${url}: HTTP 404 for story ${route.name}. Static Storybook output may be incomplete or rebuilding.`,
    );
  }
  return attempt();
}

/** A shot's capture steps: what opening the page measured, with the setup before it and the shot and measure after. */
export function stepsOf(
  opened: Opened,
  parts: { setupMs: number; screenshotMs: number; measureMs: number },
): CaptureSteps {
  const { navigateMs, settleMs, settle, storyMs } = opened;
  return {
    navigateMs: Math.round(navigateMs),
    settleMs: Math.round(settleMs),
    settle,
    ...parts,
    ...(storyMs !== undefined && { storyMs: Math.round(storyMs) }),
  };
}

/** The part of a shot that was running; a crash names it (PS-332). */
export type ShotStep = "goto" | "settle" | "screenshot";

/** Where a shot is, written as it goes so a failure can name the step it was in, and whether its page crashed. */
export type ShotProgress = { step: ShotStep; crashed: boolean };

/**
 * Load the page and wait for it to settle; returns how long each took, the page's own time. A page
 * that is used again (a pooled preview page) passes the tracker it has counted requests on since it
 * was made.
 */
export async function openPage(
  page: Page,
  url: string,
  route: Route,
  opts: { timeoutMs: number; progress: ShotProgress; inflight?: Inflight },
): Promise<Opened> {
  const { timeoutMs, progress } = opts;
  page.setDefaultNavigationTimeout(timeoutMs);
  // Before `goto`, so the requests the navigation starts are counted (a new page has had none).
  const inflight = opts.inflight ?? trackInflight(page);
  progress.step = "goto";
  const loading = performance.now();
  const resp = await navigate(page, url, route, loading + timeoutMs);
  const settling = performance.now();
  if (!resp) throw new CaptureError(`capture failed for ${url}: no response`);
  if (resp.status() >= 400) {
    const Failure = route.storybook ? StoryDocumentError : CaptureError;
    throw new Failure(`capture failed for ${url}: HTTP ${resp.status()}`);
  }
  progress.step = "settle";
  // A story's own render signal and the generic settle share one budget.
  const started = Date.now();
  const storyMs = route.storybook ? await storyWait(page, route.name, timeoutMs) : undefined;
  const left = () => Math.max(1, timeoutMs - (Date.now() - started));
  const settle = route.storybook
    ? await settleCapture(page, left(), inflight)
    : await settleNavigation(page, left(), inflight);
  if (route.actions) {
    // On the settled page, then settled again: what the actions started (a fetch, an image) is waited for too.
    await runActions(page, route.actions, started + timeoutMs);
    await settleCapture(page, left(), inflight);
  }
  return {
    navigateMs: settling - loading,
    settleMs: performance.now() - settling,
    settle,
    ...(storyMs !== undefined && { storyMs }),
  };
}

/** How long the story's own render signal took, unrounded. */
async function storyWait(page: Page, name: string, timeoutMs: number): Promise<number> {
  const waiting = performance.now();
  await awaitStory(page, name, timeoutMs);
  return performance.now() - waiting;
}

/** The context a shot is taken in: its variant's viewport and theme, and the session setup left. */
export function newShotContext(
  browser: Browser,
  variant: Variant,
  { deviceScaleFactor }: Stabilise,
  session: Session | undefined,
): Promise<BrowserContext> {
  return browser.newContext({
    viewport: variant.viewport,
    deviceScaleFactor,
    colorScheme: variant.theme,
    ...(session && { storageState: session }),
  });
}

/**
 * Pin the page clock before navigation. With `timers` it is fake timers installed and paused at the
 * instant, so nothing the page schedules fires on its own, and the clock is never advanced after
 * (the settle uses the browser's own frames; see `keepNativeRaf`). Without, only Date is fixed and
 * timers run. A real clock is left alone.
 */
export async function pinClock(
  context: BrowserContext,
  { clock, timers }: Stabilise,
): Promise<void> {
  if (clock === false) return;
  if (!timers) {
    await context.clock.setFixedTime(clock);
    return;
  }
  await context.addInitScript(keepNativeRaf);
  await context.clock.install({ time: clock });
  await context.clock.pauseAt(clock);
}
function describe(a: Action): string {
  if ("click" in a) return `click ${a.click}`;
  if ("hover" in a) return `hover ${a.hover}`;
  if ("type" in a) return `type into ${a.type}`;
  return `advance ${a.advance}ms`;
}

/**
 * Run the actions in order on the settled page, all before `deadline` (a `Date.now()` time): each
 * gets what is left of it. A selector must match one element; the clock only moves on an
 * `advance`, never by a wall-clock wait.
 */
async function runActions(page: Page, actions: Action[], deadline: number): Promise<void> {
  await inOrder(actions, async (a) => {
    const timeoutMs = Math.max(1, deadline - Date.now());
    try {
      if ("click" in a) await page.locator(a.click).click({ timeout: timeoutMs });
      else if ("hover" in a) await page.locator(a.hover).hover({ timeout: timeoutMs });
      else if ("type" in a)
        await page.locator(a.type).pressSequentially(a.text, { timeout: timeoutMs });
      else await page.clock.runFor(a.advance);
    } catch (e) {
      const msg = e instanceof Error ? e.message.split("\n")[0] : String(e);
      throw new Error(`action "${describe(a)}" failed: ${msg}`, { cause: e });
    }
    return true;
  });
}
