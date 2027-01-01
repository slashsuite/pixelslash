import { UploadError, UsageError } from "./errors.ts";
import { type GitContext, type GitOptions, gitContext, sameFilesCommit } from "./git.ts";
import type { FetchLike } from "./figma.ts";
import { isHttpUrl } from "./routes.ts";
import { type Client, isObj, send } from "./upload-client.ts";

/** Where a build with nothing captured is recorded: the server, the token and the build's project and subproject. */
export type SkippedOptions = {
  server: string;
  token: string;
  git: Omit<GitOptions, "env" | "warn">;
  projectId?: string | undefined;
  subproject?: string | undefined;
};

export type SkippedDeps = {
  fetch?: FetchLike;
  env?: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
};

function clientOf(opts: SkippedOptions, deps: SkippedDeps, warn: (m: string) => void): Client {
  return {
    fetch: deps.fetch ?? globalThis.fetch.bind(globalThis),
    base: opts.server.replace(/\/+$/, ""),
    token: opts.token,
    warn,
    sleep: deps.sleep ?? ((ms) => Bun.sleep(ms)),
  };
}

/** Open a build that no shot follows: `field` says why, and the server answers with its verdict. */
async function openUncaptured(
  opts: SkippedOptions,
  deps: SkippedDeps,
  field: { skipped: true } | { clientDiff: true; reuseCommit: string },
): Promise<{ buildId: string; body: object; git: GitContext }> {
  if (!isHttpUrl(opts.server))
    throw new UsageError(`server must be an http(s) URL: ${opts.server}`);
  const warn = deps.warn ?? (() => {});
  const ctx = await gitContext({ ...opts.git, env: deps.env ?? process.env, warn });
  const body = await send(clientOf(opts, deps, warn), {
    step: "open build",
    method: "POST",
    path: "/api/v1/builds",
    body: JSON.stringify({
      ...ctx,
      ...(opts.projectId ? { projectId: opts.projectId } : {}),
      ...(opts.subproject ? { subproject: opts.subproject } : {}),
      ...field,
    }),
  });
  if (!isObj(body) || typeof body.id !== "string")
    throw new UploadError("upload failed: server did not return a build id");
  return { buildId: body.id, body, git: ctx };
}

/**
 * Record on the server that this commit captured nothing on purpose (a task cache skipped the
 * capture): a build that is `passed` with no shots, so the commit's PixelSlash status still posts.
 * No shot is read or sent, and no baseline changes. A commit that already has a build keeps it.
 */
export async function uploadSkipped(
  opts: SkippedOptions,
  deps: SkippedDeps = {},
): Promise<{ buildId: string; recorded: boolean; git: GitContext }> {
  const { buildId, body, git } = await openUncaptured(opts, deps, { skipped: true });
  // A commit the project already built keeps that build, and nothing is recorded (`skipped: false`).
  return { buildId, recorded: !("skipped" in body) || body.skipped !== false, git };
}

/**
 * Make this commit's build from the passed build of `commit`, a commit with the same files (a pull
 * request's head, once it is merged). Its shots become baselines, and none is captured or sent.
 */
export async function uploadReused(
  opts: SkippedOptions,
  commit: string,
  deps: SkippedDeps = {},
): Promise<{ buildId: string; reused: string; git: GitContext }> {
  const reused = await sameFilesCommit(opts.git.cwd, commit);
  const field = { clientDiff: true, reuseCommit: reused } as const;
  const { buildId, body, git } = await openUncaptured(opts, deps, field);
  // A server older than `reuseCommit` ignores it and opens an empty build that waits for shots.
  if (!("status" in body) || body.status !== "passed")
    throw new UploadError("upload failed: this server cannot reuse a build; upgrade it");
  return { buildId, reused, git };
}
