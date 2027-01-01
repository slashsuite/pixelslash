import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { retryBusy } from "#/db/busy";
import type { Db } from "#/db/db";
import { syncCheckRuns } from "#/github/check-run";
import type { Reading } from "#/lib/reading";
import { r2BlobStore, r2SweepStore } from "#/storage/blobs";
import { createApplicationEnv } from "./application-env";

// Keep binding reads inside callbacks. The Worker can load before bindings are available.
export const {
  database,
  databaseBytes,
  blobStore,
  sweepStore,
  explainQueue,
  apiRateLimit,
  signInRateLimit,
  retentionDays,
  retentionMainDays,
  plans,
  alertWebhookUrl,
  retentionDelete,
  imageSigningSecret,
  modelKeySecret,
  modelHosts,
  modelFetch,
  diffLimitMpx,
  sentryConfig,
  minCliVersion,
  renderDispatch,
  defaultDiffLocation,
  startRefusal,
  githubConfig,
  allowedGithubLogins,
  googleConfig,
  publicUrl,
  checkRunDeps,
  githubChecksConfigured,
  adminLogins,
  releaseSha,
} = createApplicationEnv(() => env, {
  database: () => drizzle(retryBusy(env.DB)),
  databaseBytes: readDatabaseBytes,
  blobStore: () => r2BlobStore(env.BLOBS),
  sweepStore: () => r2SweepStore(env.BLOBS),
  explainQueue: () => env.EXPLAIN,
  apiRateLimit: () => env.API_RATE_LIMIT,
  signInRateLimit: () => env.SIGNIN_RATE_LIMIT,
});

/** Bring the builds' commit statuses up to their state; never throws. */
export const syncChecks = (db: Db, buildIds: Iterable<string>): Promise<void> =>
  syncCheckRuns(checkRunDeps(db), buildIds);

/**
 * The database's size, as D1 reports it on a query (`meta.size_after`): no file is walked. A binding
 * that does not report one (the local emulation may not) says so instead of returning 0.
 */
async function readDatabaseBytes(): Promise<Reading<number>> {
  try {
    const result = await env.DB.prepare("select 1").run();
    const bytes: unknown = result.meta?.size_after;
    if (typeof bytes === "number" && bytes > 0) return { ok: true, value: bytes };
    return { ok: false, why: "the D1 binding did not report a size (meta.size_after)" };
  } catch (error) {
    return {
      ok: false,
      why: `the size query failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
