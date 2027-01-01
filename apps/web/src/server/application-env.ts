import type { GithubConfig } from "#/auth/github";
import { type GoogleConfig, googleConfigOf } from "#/auth/google";
import { buildKind, githubStubRefusal } from "#/auth/stub-guard";
import type { Db } from "#/db/db";
import type { ExplainQueue } from "#/ai/explain-queue";
import { type ModelFetch, guardedFetch } from "#/ai/model";
import type { ModelHostPolicy } from "#/ai/model-host";
import type { Reading } from "#/lib/reading";
import { diffLocationOf } from "#/db/orgs";
import { diffLimitOf } from "#/diff/limit";
import { type GithubApp, createGithubApp, githubAppConfigOf } from "#/github/app";
import type { CheckRunDeps } from "#/github/check-run";
import { createGithubToken, githubTokenConfigOf } from "#/github/token";
import type { DiffLocation } from "#/db/schema";
import { warn } from "#/lib/log";
import { type Plans, plansOf } from "#/lib/plans";
import { retentionDaysOf } from "#/lib/retention";
import type { RawBlobStore, RawSweepStore } from "#/storage/blobs";
import type { RateLimiter } from "./rate-limit";
import type { RenderDispatch } from "#/api/render";
import { type SentryConfig, sentryConfigOf } from "./sentry-config";

/** Resolved server configuration. The launcher owns defaults and required startup checks. */
export type ApplicationVars = {
  DEFAULT_DIFF_LOCATION?: string;
  DIFF_LIMIT_MPX?: string;
  GITHUB_API_BASE: string;
  GITHUB_APP_API_BASE?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GITHUB_OAUTH_BASE: string;
  GITHUB_STATUS_TOKEN?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_OAUTH_BASE?: string;
  IMAGE_SIGNING_SECRET?: string;
  MIN_CLI_VERSION?: string;
  MODEL_KEY_SECRET?: string;
  PIXELSLASH_ADMIN_LOGINS?: string;
  PIXELSLASH_ALERT_WEBHOOK_URL?: string;
  PIXELSLASH_ALLOWED_GITHUB_LOGINS?: string;
  PIXELSLASH_ALLOW_PRIVATE_MODEL_HOSTS?: string;
  PIXELSLASH_PLANS?: string;
  PIXELSLASH_PUBLIC_URL?: string;
  PIXELSLASH_RETENTION_DAYS?: string;
  PIXELSLASH_RETENTION_DELETE?: string;
  PIXELSLASH_RETENTION_MAIN_DAYS?: string;
  RENDER_URL?: string;
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  SENTRY_RELEASE?: string;
};

export type ApplicationServices = {
  database: () => Db;
  databaseBytes: () => Promise<Reading<number>>;
  blobStore: () => RawBlobStore;
  sweepStore: () => RawSweepStore;
  explainQueue: () => ExplainQueue;
  apiRateLimit: () => RateLimiter | undefined;
  signInRateLimit: () => RateLimiter | undefined;
};

/** Server-only. Each instance owns its clients and reads current bindings on demand. */
export function createApplicationEnv(
  readVars: () => ApplicationVars,
  services: ApplicationServices,
) {
  /** How many days a PR build lives; undefined is retention off, the default. */
  const retentionDays = (): number | undefined =>
    retentionDaysOf(readVars().PIXELSLASH_RETENTION_DAYS);

  /**
   * How many days a default-branch build lives; undefined, the default, is never. A build that holds a
   * current baseline, and each project's newest default-branch build, stay whatever its age.
   */
  const retentionMainDays = (): number | undefined =>
    retentionDaysOf(readVars().PIXELSLASH_RETENTION_MAIN_DAYS);

  let plansWarned = false;

  /**
   * The plans (`PIXELSLASH_PLANS`, a secret: `#/lib/plans`); unset is none. A value that does not
   * parse is none too, and is logged once per instance rather than failing a request.
   */
  function plans(): Plans {
    const parsed = plansOf(readVars().PIXELSLASH_PLANS);
    if (parsed.problem && !plansWarned) {
      plansWarned = true;
      warn(`${parsed.problem}; treating it as no plans`);
    }
    return parsed.plans;
  }

  /** Where the database size alert is posted, once a day (a secret, never in config); unset is log only. */
  const alertWebhookUrl = (): string | undefined =>
    readVars().PIXELSLASH_ALERT_WEBHOOK_URL || undefined;

  /** Whether the scheduled sweep deletes; anything but `true` only logs what it would delete. */
  const retentionDelete = (): boolean => readVars().PIXELSLASH_RETENTION_DELETE === "true";

  /** Signs the short-lived image URLs; a deployment sets it with `wrangler secret put`. */
  function imageSigningSecret(): string {
    const secret = readVars().IMAGE_SIGNING_SECRET;
    if (!secret) throw new Error("IMAGE_SIGNING_SECRET must be set to sign image URLs");
    return secret;
  }

  /**
   * Seals a project's model API key at rest; a deployment sets it with `wrangler secret put`.
   * Unset is not an error here: saving a key then fails with a named error, and reading a sealed one
   * means no model for that project (`projectModelFor`).
   */
  const modelKeySecret = (): string | undefined => readVars().MODEL_KEY_SECRET || undefined;

  /**
   * Which hosts a project's model may be on: public ones, unless the self-host sets
   * `PIXELSLASH_ALLOW_PRIVATE_MODEL_HOSTS=1` to run its own model on its own network.
   */
  const modelHosts = (): ModelHostPolicy => ({
    allowPrivate: readVars().PIXELSLASH_ALLOW_PRIVATE_MODEL_HOSTS === "1",
  });

  /** The transport for every model call: the host checked again, after resolving, under `modelHosts`. */
  const modelFetch = (): ModelFetch => guardedFetch(modelHosts());

  /**
   * The self-host's admission limit for a server diff, in Mpx (`DIFF_LIMIT_MPX`): a pair over it ends
   * the build `errored`, naming the size. Cloudflare never sets it, and unset admits every shot.
   */
  const diffLimitMpx = (): number | undefined => diffLimitOf(readVars().DIFF_LIMIT_MPX);

  /**
   * Where this deployment reports its errors: null without a DSN, which is the whole
   * feature switched off. The same config goes to the browser, so both report as one release.
   */
  const sentryConfig = (): SentryConfig | null => sentryConfigOf(readVars());

  /** The oldest CLI the API takes (`x.y.z`); empty takes any. Set in `vars`. */
  const minCliVersion = (): string | undefined => readVars().MIN_CLI_VERSION || undefined;

  /**
   * Where a bundle build goes to be rendered (`RENDER_URL`, docs/storybook-bundle-render.md): the
   * renderer's job endpoint, which only a self-host runs. Empty refuses bundle builds.
   */
  const renderDispatch = (): RenderDispatch | undefined => {
    const url = readVars().RENDER_URL;
    return url ? { url } : undefined;
  };

  /** Where a new project diffs: `DEFAULT_DIFF_LOCATION`, read by `diffLocationOf`. */
  const defaultDiffLocation = (): DiffLocation => diffLocationOf(readVars().DEFAULT_DIFF_LOCATION);

  /**
   * The GitHub logins allowed into the operator health page, comma-separated. Unset or empty
   * switches the page off: `/_admin` is a 404 for everyone.
   */
  const adminLogins = (): string | undefined => readVars().PIXELSLASH_ADMIN_LOGINS || undefined;

  /** The commit this release was stamped with at deploy (`SENTRY_RELEASE`); empty when it was not. */
  const releaseSha = (): string => readVars().SENTRY_RELEASE?.trim() ?? "";

  return {
    database: () => services.database(),
    databaseBytes: () => services.databaseBytes(),
    blobStore: () => services.blobStore(),
    sweepStore: () => services.sweepStore(),
    explainQueue: () => services.explainQueue(),
    apiRateLimit: () => services.apiRateLimit(),
    signInRateLimit: () => services.signInRateLimit(),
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
    ...authentication(readVars),
    adminLogins,
    releaseSha,
  };
}

function authentication(readVars: () => ApplicationVars) {
  /** Why this deployment may not start: a production build pointed at the GitHub stand-in. */
  const startRefusal = (): string | null => githubStubRefusal(buildKind(), readVars());

  function githubConfig(): GithubConfig {
    const env = readVars();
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
  const allowedGithubLogins = (): string | undefined =>
    readVars().PIXELSLASH_ALLOWED_GITHUB_LOGINS || undefined;

  /**
   * Sign in with Google, or null without `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`: then
   * the sign-in page shows no Google button and `/auth/google` is a 404. Null too under an allowlist of
   * GitHub logins, which a Google sign-in cannot prove.
   */
  const googleConfig = (): GoogleConfig | null =>
    allowedGithubLogins() ? null : googleConfigOf(readVars());

  /**
   * The deployment's GitHub App, or null without `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY`.
   * One client per instance, so its installation tokens are cached across requests until they near
   * expiry.
   */
  let app: GithubApp | undefined;

  function githubApp(): GithubApp | null {
    const config = githubAppConfigOf(readVars());
    if (!config) return null;
    app ??= createGithubApp(config);
    return app;
  }

  /**
   * The deployment's token for commit statuses, or null without `GITHUB_STATUS_TOKEN`.
   * Only used when there is no App.
   */
  let statusToken: GithubApp | undefined;

  function githubToken(): GithubApp | null {
    const config = githubTokenConfigOf(readVars());
    if (!config) return null;
    statusToken ??= createGithubToken(config);
    return statusToken;
  }

  /** The configured public URL (`PIXELSLASH_PUBLIC_URL`), or undefined when empty. */
  const publicUrl = (): string | undefined => readVars().PIXELSLASH_PUBLIC_URL || undefined;

  /** What a build's check is synced with: the App, else the token, and the public URL its link points at. */
  const checkRunDeps = (db: Db): CheckRunDeps => ({
    db,
    app: githubApp(),
    token: githubToken(),
    publicUrl: publicUrl(),
  });

  /** Whether the deployment can post a build's verdict to GitHub (App or token), for the settings' note. */
  const githubChecksConfigured = (): boolean => githubApp() !== null || githubToken() !== null;

  return {
    startRefusal,
    githubConfig,
    allowedGithubLogins,
    googleConfig,
    publicUrl,
    checkRunDeps,
    githubChecksConfigured,
  };
}
