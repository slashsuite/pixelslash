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
import { syncEnded } from "#/api/abandoned";
import { webhookPost } from "#/lib/size-alert";
import { runScheduled, runExplainBatch } from "#/server/background";

// A production build pointed at the GitHub stand-in does not start (PS-250): the throw fails the
// Worker's load, so `wrangler deploy` and the self-host's start stop with this message.
const refused = startRefusal();
if (refused) throw new Error(refused);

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
    const to = movedTo(new URL(request.url), request.method);
    if (to) return Response.redirect(to, 301);
    return handler.fetch(request);
  },
  async scheduled(): Promise<void> {
    await runScheduled({
      database,
      checkRunDeps,
      syncEnded,
      sweepStore,
      alertWebhookUrl,
      databaseBytes,
      webhookPost,
      retentionDays,
      retentionMainDays,
      plans,
      retentionDelete,
      reportError,
    });
  },
  async queue(batch: { messages: readonly ExplainDelivery[] }): Promise<void> {
    await runExplainBatch(
      { blobStore, database, modelKeySecret, modelFetch, checkRunDeps, consumeExplain },
      batch.messages,
    );
  },
});
