import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { ABANDONED_AFTER_MS } from "#/db/abandoned";
import type { Build } from "#/db/builds";
import { waitingBundleBuilds } from "#/db/render-builds";
import { reportError } from "#/server/sentry";
import { orgBlobs } from "#/storage/blobs";
import { type RenderCtx, type RenderDispatch, bundleKey } from "./render";
import { renderToken } from "./render-token";

/** How long a bundle build may wait to reach the renderer's queue before the server looks for it there. */
const RECONCILE_GRACE_MS = 60 * 1000;
/** The least time between two looks at the renderer's queue, in one server process. */
export const RECONCILE_EVERY_MS = 30 * 1000;
/** The most builds one look hands again: the renderer's own queue takes 50. */
const RECONCILE_LIMIT = 20;
/** How long a look waits on each renderer call: it runs inside an API request. */
const RENDERER_TIMEOUT_MS = 5000;

type ReconcileCtx = Pick<RenderCtx, "db" | "store" | "imageSecret" | "render">;
type ReconcileOptions = { now?: number; graceMs?: number };
type Send = NonNullable<RenderDispatch["fetch"]>;

const ids = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((id) => typeof id === "string");

/** What the renderer's `GET /health` says it holds, or null when it cannot be read. */
async function workerHolds(render: RenderDispatch, send: Send): Promise<Set<string> | null> {
  const res = await send(new URL("/health", render.url).href, {
    method: "GET",
    signal: AbortSignal.timeout(RENDERER_TIMEOUT_MS),
  }).catch(() => null);
  if (!res?.ok) return null;
  return heldIn(await res.json().catch(() => null));
}

/** The ids a `/health` body names, or null when it is not one. */
function heldIn(health: unknown): Set<string> | null {
  if (typeof health !== "object" || health === null) return null;
  if (!("queuedIds" in health) || !("rendering" in health) || !("spent" in health)) return null;
  const { queuedIds, rendering, spent } = health;
  if (!ids(queuedIds) || !ids(rendering) || !ids(spent)) return null;
  return new Set([...queuedIds, ...rendering, ...spent]);
}

/** Whether `build` is a bundle build that has waited past the grace window for its render. */
export function waitingPastGrace(
  build: Pick<Build, "status" | "renderPlan" | "createdAt">,
  { now = Date.now(), graceMs = RECONCILE_GRACE_MS }: ReconcileOptions = {},
): boolean {
  return (
    build.status === "uploading" &&
    build.renderPlan !== null &&
    now - build.createdAt.getTime() > graceMs
  );
}

/**
 * Hand the renderer again each bundle build it lost: one still `uploading`, past the grace window,
 * whose bundle is stored (so its CLI is done sending it), and that the renderer's `/health` shows
 * neither queued nor rendering (it was down when the build was finalised, or lost the job before
 * writing its queue to disk). Each goes with a fresh render token, as finalise sends it; the renderer
 * takes a build it already holds once. A renderer that cannot be read, or refuses a job (`503`, its
 * queue is full), ends the look and changes no build: the abandoned sweep still ends one that never
 * renders. Returns the ids handed again. Never throws: a miss is reported and the request goes on.
 */
export async function reconcileRenderQueue(
  ctx: ReconcileCtx,
  { now = Date.now(), graceMs = RECONCILE_GRACE_MS }: ReconcileOptions = {},
): Promise<string[]> {
  const render = ctx.render;
  if (!render) return [];
  try {
    const window = { after: new Date(now - ABANDONED_AFTER_MS), before: new Date(now - graceMs) };
    // Nothing waiting, nothing to ask the renderer.
    if ((await waitingBundleBuilds(ctx.db, { ...window, limit: 1 })).length === 0) return [];
    const send = render.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
    const held = await workerHolds(render, send);
    if (!held) return [];
    // Read again after the renderer answered: a build it finished meanwhile is no longer uploading.
    const lost = (await waitingBundleBuilds(ctx.db, window)).filter((b) => !held.has(b.id));
    const handed: string[] = [];
    await inOrder(lost, async ({ id, orgId }) => {
      // No bundle yet: its CLI may still be sending it, and finalise hands it then.
      if (!(await orgBlobs(ctx.store, orgId).has(bundleKey(id)))) return true;
      const token = await renderToken(ctx.imageSecret(), id);
      const res = await send(render.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ buildId: id, token }),
        signal: AbortSignal.timeout(RENDERER_TIMEOUT_MS),
      }).catch(() => null);
      if (!res?.ok) return false;
      handed.push(id);
      // The cap counts builds handed, not rows read: held and unsent builds must not hide later ones.
      return handed.length < RECONCILE_LIMIT;
    });
    return handed;
  } catch (e) {
    reportError(e, { area: "render-reconcile" });
    return [];
  }
}

let lastReconcile = Number.NEGATIVE_INFINITY;

/** Forget the last look, so the next `reconcileSometimes` runs: for tests. */
export function resetReconcileThrottle(): void {
  lastReconcile = Number.NEGATIVE_INFINITY;
}

/** `reconcileRenderQueue`, at most once per `RECONCILE_EVERY_MS` in this process. */
export async function reconcileSometimes(
  ctx: ReconcileCtx,
  opts: ReconcileOptions = {},
): Promise<string[]> {
  if (!ctx.render) return [];
  const now = opts.now ?? Date.now();
  if (now - lastReconcile < RECONCILE_EVERY_MS) return [];
  lastReconcile = now;
  return reconcileRenderQueue(ctx, { ...opts, now });
}
