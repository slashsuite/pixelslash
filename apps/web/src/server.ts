import handler from "@tanstack/react-start/server-entry";
import { type ExplainDelivery, consumeExplain } from "#/ai/explain-queue";
import {
  blobStore,
  checkRunDeps,
  database,
  modelFetch,
  modelKeySecret,
  plans,
  alertWebhookUrl,
  databaseBytes,
  retentionDays,
  retentionDelete,
  retentionMainDays,
  startRefusal,
  sweepStore,
} from "#/server/env";
import { movedTo } from "#/server/moved";
import { reportError, withOptionalSentry } from "#/server/sentry";
import type { Db } from "#/db/db";
import { sweepAbandoned } from "#/db/abandoned";
import { sweepOrphans } from "#/db/orphans";
import { purgeDeletedOrgs, purgeSummary } from "#/db/org-delete";
import { sweepRetention } from "#/db/retention";
import { planRetentionWindows } from "#/db/org-plans";
import { SWEEP_BATCH, orphanSummary, sweepSummary } from "#/lib/retention";
import { checkDatabaseSize, webhookPost } from "#/lib/size-alert";
import { syncEnded } from "#/api/abandoned";
import { warn } from "#/lib/log";
import { type SweepBlobStore, orgBlobs, orgSweepBlobs, sizeAlertMarks } from "#/storage/blobs";

// A production build pointed at the GitHub stand-in does not start (PS-250): the throw fails the
// Worker's load, so `wrangler deploy` and the self-host's start stop with this message.
const refused = startRefusal();
if (refused) throw new Error(refused);

/** Orphaned images one scheduled sweep takes. */
const ORPHAN_BATCH = 1000;

/** The retention sweep, when a window is on. */
async function retentionSweep(db: Db, storeFor: (orgId: string) => SweepBlobStore): Promise<void> {
  const days = retentionDays();
  const mainDays = retentionMainDays();
  // Unread, this run skips the sweep: it deletes, and an org's own window may be the longer one.
  const orgDays = await planRetentionWindows(db, plans()).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    warn(`retention sweep skipped: cannot read the orgs' plans: ${reason}`);
    reportError(error, { sweep: "retention" });
    return null;
  });
  if (!orgDays || (days === undefined && mainDays === undefined && orgDays.size === 0)) return;
  const { plan, result } = await sweepRetention(db, storeFor, {
    days,
    orgDays,
    mainDays,
    now: new Date(),
    limit: SWEEP_BATCH,
    dryRun: !retentionDelete(),
  });
  warn(sweepSummary(plan, result));
}

/**
 * The Worker's entry: TanStack Start's `fetch`, after the 301s of addresses that moved (`movedTo`:
 * the old docs site's paths), the explain queue's consumer (ob 1875), which
 * explains each finalised build's changed shots with the project's model off the request, and the
 * hourly sweep: abandoned builds end `errored` first (PS-324, always on), then the database size alert, which only tells, then the retention sweep (PS-239), which does nothing
 * until `PIXELSLASH_RETENTION_DAYS` or `PIXELSLASH_RETENTION_MAIN_DAYS` is set or an org's plan sets
 * `retentionDays` (which replaces the branch window for that org's builds), then the orphaned
 * images, then the purge of deleted orgs. Both age-based sweeps (retention and orphans) only log what they would delete until `PIXELSLASH_RETENTION_DELETE` is `true`; the purge of an org its owner deleted always deletes, whatever that flag says. With it
 * on, an upload that reuses an image the orphan sweep is deleting keeps it (`src/db/orphans.ts`). All report their errors to Sentry when `SENTRY_DSN` is set (PS-227) and run unwrapped when it is not.
 */
export default withOptionalSentry({
  fetch: (request) => {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return new Response("pixelslash-ok", {
        headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" },
      });
    }
    const to = movedTo(url, request.method);
    if (to) return Response.redirect(to, 301);
    return handler.fetch(request);
  },
  async scheduled(): Promise<void> {
    const db = database();
    const ended = await sweepAbandoned(db, { now: new Date(), limit: SWEEP_BATCH });
    if (ended.length > 0) {
      warn(`ended ${ended.length} abandoned build(s): ${ended.join(", ")}`);
      await syncEnded(checkRunDeps(db), ended);
    }
    const store = sweepStore();
    const marks = sizeAlertMarks(store);
    // Before the sweeps, so one that throws (or runs out of time on a big database) cannot silence it.
    const url = alertWebhookUrl();
    await checkDatabaseSize({
      bytes: await databaseBytes(),
      now: new Date(),
      log: warn,
      ...(url && { post: webhookPost(url) }),
      alreadySent: marks.sent,
      markSent: marks.mark,
    });
    const storeFor = (orgId: string) => orgSweepBlobs(store, orgId);
    await retentionSweep(db, storeFor);
    const orphans = await sweepOrphans(db, storeFor, {
      now: new Date(),
      limit: ORPHAN_BATCH,
      dryRun: !retentionDelete(),
    });
    if (orphans.plan.orphans.length > 0) warn(orphanSummary(orphans.plan, orphans.result));
    // Last, so a deleted org that keeps failing to purge cannot stop the sweeps above.
    // Never a dry run: the owner asked for the delete, and PIXELSLASH_RETENTION_DELETE guards only the age-based sweeps.
    const purges = await purgeDeletedOrgs(db, store);
    for (const line of purgeSummary(purges)) warn(line);
    for (const { orgId, error } of purges)
      if (error !== undefined) reportError(error, { sweep: "org-purge", orgId });
  },
  async queue(batch: { messages: readonly ExplainDelivery[] }): Promise<void> {
    const store = blobStore();
    const blobs = (orgId: string) => orgBlobs(store, orgId);
    const db = database();
    await consumeExplain(
      {
        db,
        blobs,
        modelKeySecret: modelKeySecret(),
        modelFetch: modelFetch(),
        checkRuns: checkRunDeps(db),
      },
      batch.messages,
    );
  },
});
