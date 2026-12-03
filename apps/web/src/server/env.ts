import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import type { GithubConfig } from "#/auth/github";
import { type GoogleConfig, googleConfigOf } from "#/auth/google";
import { buildKind, githubStubRefusal } from "#/auth/stub-guard";
import type { Db } from "#/db/db";
import type { ExplainQueue } from "#/ai/explain-queue";
import { type ModelFetch, guardedFetch } from "#/ai/model";
import type { ModelHostPolicy } from "#/ai/model-host";
import type { Reading } from "#/lib/reading";
import { retryBusy } from "#/db/busy";
import { diffLocationOf } from "#/db/orgs";
import { diffLimitOf } from "#/diff/limit";
import { type GithubApp, createGithubApp, githubAppConfigOf } from "#/github/app";
import { type CheckRunDeps, syncCheckRuns } from "#/github/check-run";
import { createGithubToken, githubTokenConfigOf } from "#/github/token";
import type { DiffLocation } from "#/db/schema";
import { warn } from "#/lib/log";
import { type Plans, plansOf } from "#/lib/plans";
import { retentionDaysOf } from "#/lib/retention";
import { type RawBlobStore, type RawSweepStore, r2BlobStore, r2SweepStore } from "#/storage/blobs";
import type { RateLimiter } from "./rate-limit";
import type { RenderDispatch } from "#/api/render";
import { type SentryConfig, sentryConfigOf } from "./sentry-config";

/**
 * The one place that touches the Worker's bindings; everything below takes plain values. A locked
 * database (a deploy migrating the self-host's D1) is waited out, not an error (PS-228).
 */
export const database = (): Db => drizzle(retryBusy(env.DB));

/** The bucket, read only: a write goes through `orgBlobs` and the other wrappers in `#/storage/blobs`. */
export const blobStore = (): RawBlobStore => r2BlobStore(env.BLOBS);

/** The store with the listing and bulk delete the retention sweep needs (PS-239). */
export const sweepStore = (): RawSweepStore => r2SweepStore(env.BLOBS);

/** How many days a PR build lives (PS-239); undefined is retention off, the default. */
export const retentionDays = (): number | undefined =>
  retentionDaysOf(env.PIXELSLASH_RETENTION_DAYS);

/**
 * How many days a default-branch build lives; undefined, the default, is never. A build that holds a
 * current baseline, and each project's newest default-branch build, stay whatever its age.
 */
export const retentionMainDays = (): number | undefined =>
  retentionDaysOf(env.PIXELSLASH_RETENTION_MAIN_DAYS);

let plansWarned = false;

/**
 * The plans (`PIXELSLASH_PLANS`, a secret: `#/lib/plans`); unset is none. A value that does not
 * parse is none too, and is logged once per isolate rather than failing a request.
 */
export function plans(): Plans {
  const parsed = plansOf(env.PIXELSLASH_PLANS);
  if (parsed.problem && !plansWarned) {
    plansWarned = true;
    warn(`${parsed.problem}; treating it as no plans`);
  }
  return parsed.plans;
}

/** Where the database size alert is posted, once a day (a secret, never in config); unset is log only. */
export const alertWebhookUrl = (): string | undefined =>
  env.PIXELSLASH_ALERT_WEBHOOK_URL || undefined;

/** Whether the scheduled sweep deletes; anything but `true` only logs what it would delete. */
export const retentionDelete = (): boolean => env.PIXELSLASH_RETENTION_DELETE === "true";

/** The queue a run's changed shots are explained from (ob 1875); its consumer is `src/server.ts`. */
export const explainQueue = (): ExplainQueue => env.EXPLAIN;

/** Signs the short-lived image URLs; a deployment sets it with `wrangler secret put`. */
export function imageSigningSecret(): string {
  const secret = env.IMAGE_SIGNING_SECRET;
  if (!secret) throw new Error("IMAGE_SIGNING_SECRET must be set to sign image URLs");
  return secret;
}

/**
 * Seals a project's model API key at rest (ob 1786); a deployment sets it with `wrangler secret put`.
 * Unset is not an error here: saving a key then fails with a named error, and reading a sealed one
 * means no model for that project (`projectModelFor`).
 */
export const modelKeySecret = (): string | undefined => env.MODEL_KEY_SECRET || undefined;

/**
 * Which hosts a project's model may be on (PS-250): public ones, unless the self-host sets
 * `PIXELSLASH_ALLOW_PRIVATE_MODEL_HOSTS=1` to run its own model on its own network.
 */
export const modelHosts = (): ModelHostPolicy => ({
  allowPrivate: env.PIXELSLASH_ALLOW_PRIVATE_MODEL_HOSTS === "1",
});

/** The transport for every model call: the host checked again, after resolving, under `modelHosts`. */
export const modelFetch = (): ModelFetch => guardedFetch(modelHosts());

/** The rate limits (PS-250): Cloudflare's bindings, undefined (no limit) where there are none. */
export const apiRateLimit = (): RateLimiter | undefined => env.API_RATE_LIMIT;
export const signInRateLimit = (): RateLimiter | undefined => env.SIGNIN_RATE_LIMIT;

/**
 * The self-host's admission limit for a server diff, in Mpx (`DIFF_LIMIT_MPX`): a pair over it ends
 * the build `errored`, naming the size. Cloudflare never sets it, and unset admits every shot.
 */
export const diffLimitMpx = (): number | undefined => diffLimitOf(env.DIFF_LIMIT_MPX);

/**
 * Where this deployment reports its errors (PS-227): null without a DSN, which is the whole
 * feature switched off. The same config goes to the browser, so both report as one release.
 */
export const sentryConfig = (): SentryConfig | null => sentryConfigOf(env);

/** The oldest CLI the API takes (`x.y.z`, ob 1729); empty takes any. Set in `vars`. */
export const minCliVersion = (): string | undefined => env.MIN_CLI_VERSION || undefined;

/**
 * Where a bundle build goes to be rendered (`RENDER_URL`, docs/storybook-bundle-render.md): the
 * renderer's job endpoint, which only a self-host runs. Empty refuses bundle builds.
 */
export const renderDispatch = (): RenderDispatch | undefined =>
  env.RENDER_URL ? { url: env.RENDER_URL } : undefined;

/** Where a new project diffs (ob 1727): `DEFAULT_DIFF_LOCATION`, read by `diffLocationOf`. */
export const defaultDiffLocation = (): DiffLocation => diffLocationOf(env.DEFAULT_DIFF_LOCATION);

/** Why this deployment may not start (PS-250): a production build pointed at the GitHub stand-in. */
export const startRefusal = (): string | null => githubStubRefusal(buildKind(), env);

export function githubConfig(): GithubConfig {
  const clientSecret = env.GITHUB_CLIENT_SECRET;
  if (!env.GITHUB_CLIENT_ID || !clientSecret)
    throw new Error("GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET must be set");
  return {
    clientId: env.GITHUB_CLIENT_ID,
    clientSecret,
    oauthBase: env.GITHUB_OAUTH_BASE,
    apiBase: env.GITHUB_API_BASE,
  };
}

/**
 * The GitHub logins that may sign in, comma-separated (`PIXELSLASH_ALLOWED_GITHUB_LOGINS`); unset or
 * empty lets anyone in, as before. The hosted app leaves it empty.
 */
export const allowedGithubLogins = (): string | undefined =>
  env.PIXELSLASH_ALLOWED_GITHUB_LOGINS || undefined;

/**
 * Sign in with Google (PS-274), or null without `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`: then
 * the sign-in page shows no Google button and `/auth/google` is a 404. Null too under an allowlist of
 * GitHub logins, which a Google sign-in cannot prove.
 */
export const googleConfig = (): GoogleConfig | null =>
  allowedGithubLogins() ? null : googleConfigOf(env);

/**
 * The deployment's GitHub App (PS-23), or null without `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY`.
 * One client per isolate, so its installation tokens are cached across requests until they near
 * expiry.
 */
let app: GithubApp | undefined;

function githubApp(): GithubApp | null {
  const config = githubAppConfigOf(env);
  if (!config) return null;
  app ??= createGithubApp(config);
  return app;
}

/**
 * The deployment's token for commit statuses (PS-235), or null without `GITHUB_STATUS_TOKEN`.
 * Only used when there is no App.
 */
let statusToken: GithubApp | undefined;

function githubToken(): GithubApp | null {
  const config = githubTokenConfigOf(env);
  if (!config) return null;
  statusToken ??= createGithubToken(config);
  return statusToken;
}

/** The configured public URL (`PIXELSLASH_PUBLIC_URL`), or undefined when empty. */
export const publicUrl = (): string | undefined => env.PIXELSLASH_PUBLIC_URL || undefined;

/** What a build's check is synced with: the App, else the token, and the public URL its link points at. */
export const checkRunDeps = (db: Db): CheckRunDeps => ({
  db,
  app: githubApp(),
  token: githubToken(),
  publicUrl: publicUrl(),
});

/** Whether the deployment can post a build's verdict to GitHub (App or token), for the settings' note. */
export const githubChecksConfigured = (): boolean => githubApp() !== null || githubToken() !== null;

/** Bring the builds' commit statuses up to their state (PS-23); never throws. */
export const syncChecks = (db: Db, buildIds: Iterable<string>): Promise<void> =>
  syncCheckRuns(checkRunDeps(db), buildIds);

/**
 * The GitHub logins allowed into the operator health page (PS-330), comma-separated. Unset or empty
 * switches the page off: `/_admin` is a 404 for everyone.
 */
export const adminLogins = (): string | undefined => env.PIXELSLASH_ADMIN_LOGINS || undefined;

/** The commit this release was stamped with at deploy (`SENTRY_RELEASE`); empty when it was not. */
export const releaseSha = (): string => env.SENTRY_RELEASE?.trim() ?? "";

/**
 * The database's size, as D1 reports it on a query (`meta.size_after`): no file is walked. A binding
 * that does not report one (the local emulation may not) says so instead of returning 0.
 */
export async function databaseBytes(): Promise<Reading<number>> {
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
