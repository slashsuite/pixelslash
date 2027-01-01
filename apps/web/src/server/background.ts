import type { Db } from "#/db/db";
import { sweepAbandoned } from "#/db/abandoned";
import { sweepOrphans } from "#/db/orphans";
import { purgeDeletedOrgs, purgeSummary } from "#/db/org-delete";
import { sweepRetention } from "#/db/retention";
import { planRetentionWindows } from "#/db/org-plans";
import { SWEEP_BATCH, orphanSummary, sweepSummary } from "#/lib/retention";
import { checkDatabaseSize } from "#/lib/size-alert";
import type { syncEnded } from "#/api/abandoned";
import { warn } from "#/lib/log";
import { type SweepBlobStore, orgBlobs, orgSweepBlobs, sizeAlertMarks } from "#/storage/blobs";

import type { ExplainDelivery, consumeExplain } from "#/ai/explain-queue";
import type { createApplicationEnv } from "./application-env";
import type { webhookPost } from "#/lib/size-alert";

type Application = ReturnType<typeof createApplicationEnv>;

type ScheduledDeps = Pick<
  Application,
  | "database"
  | "checkRunDeps"
  | "sweepStore"
  | "alertWebhookUrl"
  | "databaseBytes"
  | "retentionDays"
  | "retentionMainDays"
  | "plans"
  | "retentionDelete"
> & {
  syncEnded: typeof syncEnded;
  webhookPost: typeof webhookPost;
  reportError: (error: unknown, tags: Record<string, string>) => void;
};

type ExplainDeps = Pick<
  Application,
  "database" | "checkRunDeps" | "blobStore" | "modelKeySecret" | "modelFetch"
> & { consumeExplain: typeof consumeExplain };

/** Orphaned images one scheduled sweep takes. */
const ORPHAN_BATCH = 1000;

/** The retention sweep, when a window is on. */
async function retentionSweep(
  deps: ScheduledDeps,
  db: Db,
  storeFor: (orgId: string) => SweepBlobStore,
): Promise<void> {
  const days = deps.retentionDays();
  const mainDays = deps.retentionMainDays();
  // Unread, this run skips the sweep: it deletes, and an org's own window may be the longer one.
  const orgDays = await planRetentionWindows(db, deps.plans()).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    warn(`retention sweep skipped: cannot read the orgs' plans: ${reason}`);
    deps.reportError(error, { sweep: "retention" });
    return null;
  });
  if (!orgDays || (days === undefined && mainDays === undefined && orgDays.size === 0)) return;
  const { plan, result } = await sweepRetention(db, storeFor, {
    days,
    orgDays,
    mainDays,
    now: new Date(),
    limit: SWEEP_BATCH,
    dryRun: !deps.retentionDelete(),
  });
  warn(sweepSummary(plan, result));
}

export async function runScheduled(deps: ScheduledDeps): Promise<void> {
  const db = deps.database();
  const ended = await sweepAbandoned(db, { now: new Date(), limit: SWEEP_BATCH });
  if (ended.length > 0) {
    warn(`ended ${ended.length} abandoned build(s): ${ended.join(", ")}`);
    await deps.syncEnded(deps.checkRunDeps(db), ended);
  }
  const store = deps.sweepStore();
  const marks = sizeAlertMarks(store);
  // Before the sweeps, so one that throws (or runs out of time on a big database) cannot silence it.
  const url = deps.alertWebhookUrl();
  await checkDatabaseSize({
    bytes: await deps.databaseBytes(),
    now: new Date(),
    log: warn,
    ...(url && { post: deps.webhookPost(url) }),
    alreadySent: marks.sent,
    markSent: marks.mark,
  });
  const storeFor = (orgId: string) => orgSweepBlobs(store, orgId);
  await retentionSweep(deps, db, storeFor);
  const orphans = await sweepOrphans(db, storeFor, {
    now: new Date(),
    limit: ORPHAN_BATCH,
    dryRun: !deps.retentionDelete(),
  });
  if (orphans.plan.orphans.length > 0) warn(orphanSummary(orphans.plan, orphans.result));
  // Last, so a deleted org that keeps failing to purge cannot stop the sweeps above.
  // Never a dry run: the owner asked for the delete, and PIXELSLASH_RETENTION_DELETE guards only the age-based sweeps.
  const purges = await purgeDeletedOrgs(db, store);
  for (const line of purgeSummary(purges)) warn(line);
  for (const { orgId, error } of purges)
    if (error !== undefined) deps.reportError(error, { sweep: "org-purge", orgId });
}

export async function runExplainBatch(
  deps: ExplainDeps,
  messages: readonly ExplainDelivery[],
): Promise<void> {
  const store = deps.blobStore();
  const blobs = (orgId: string) => orgBlobs(store, orgId);
  const db = deps.database();
  await deps.consumeExplain(
    {
      db,
      blobs,
      modelKeySecret: deps.modelKeySecret(),
      modelFetch: deps.modelFetch(),
      checkRuns: deps.checkRunDeps(db),
    },
    messages,
  );
}
