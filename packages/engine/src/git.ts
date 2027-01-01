import { UploadError, UsageError } from "./errors.ts";
import { inOrder } from "./in-order.ts";

/** What the server needs to know about where a build sits in history. */
export type GitContext = {
  commitSha: string;
  branch: string;
  /** Null when the base branch is not in the checkout (a shallow clone). */
  mergeBaseSha: string | null;
  /**
   * The merge-base's first-parent ancestors, nearest first, at most `MAX_ANCESTORS`; HEAD's own
   * (20) when there is no merge-base.
   */
  ancestorShas: string[];
  prNumber: number | null;
  /**
   * The id of the CI run the push started, so the server can order a pull request's heads by it
   * (`supersedeBundleBuilds`): GitHub creates that run when the push comes in, and a re-run keeps
   * its id. In a `pull_request`, `pull_request_target` or `push` run that is `GITHUB_RUN_ID`; in a
   * `workflow_run` run it is the run it follows (`workflow_run.id` in the event payload), when a
   * push started that one, since its own run is created only when that one ends. Any other trigger (a `workflow_dispatch`, a
   * `schedule`), or none, sends null, and the server orders that build by arrival.
   */
  ciRunId: number | null;
};

/**
 * The server accepts at most this many; the baseline pick takes the nearest. Deep enough for a
 * project that nx/turbo "affected" skipped for a long stretch of main (ob 1788).
 */
const MAX_ANCESTORS = 200;

/** With no merge-base there is no history to walk but HEAD's own, and it stays as it was. */
const HEAD_ANCESTORS = 20;

export type GitOptions = {
  cwd: string;
  baseBranch: string;
  branch: string | undefined;
  pr: number | undefined;
  env: NodeJS.ProcessEnv;
  warn: (message: string) => void;
  /** The command asking, for its messages. Default `upload`. */
  command?: "upload" | "check";
  /** Reads the event payload at `GITHUB_EVENT_PATH`; undefined when it cannot. Default: the file. */
  readEvent?: (path: string) => Promise<string | undefined>;
};

/** stdout of `git <args>` trimmed, or undefined when git exits non-zero. */
async function git(cwd: string, args: string[]): Promise<string | undefined> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "ignore" });
  const out = await new Response(proc.stdout).text();
  return (await proc.exited) === 0 ? out.trim() : undefined;
}

/** `commit`'s full SHA, when the commit checked out here holds exactly the files `commit` does. */
export async function sameFilesCommit(cwd: string, commit: string): Promise<string> {
  const named = ["rev-parse", "--verify", "-q", "--end-of-options"];
  const sha = await git(cwd, [...named, `${commit}^{commit}`]);
  if (!sha) throw new UploadError(`${commit} is not a commit in this checkout: fetch it first`);
  if ((await git(cwd, [...named, `${sha}^{tree}`])) !== (await git(cwd, [...named, "HEAD^{tree}"])))
    throw new UploadError(`${sha.slice(0, 7)} and HEAD hold different files: capture instead`);
  return sha;
}

function prFromRef(ref: string | undefined): number | null {
  const m = /^refs\/pull\/(\d+)\//.exec(ref ?? "");
  return m?.[1] ? Number(m[1]) : null;
}

/** A positive run number, or null for anything else (unset, empty, not a whole number). */
function runId(raw: string | undefined): number | null {
  const n = Number(raw);
  return raw && /^\d+$/.test(raw) && Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** The triggers whose own run is created by the push. */
const PUSH_EVENTS = new Set(["pull_request", "pull_request_target", "push"]);

async function readFileText(path: string): Promise<string | undefined> {
  try {
    return await Bun.file(path).text();
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

/** The run a `workflow_run` event payload follows, or null when it is not there. */
function followedRun(payload: string | undefined): object | null {
  try {
    const event: unknown = JSON.parse(payload ?? "");
    const run = isObject(event) && "workflow_run" in event ? event.workflow_run : null;
    return isObject(run) ? run : null;
  } catch {
    return null;
  }
}

/**
 * `workflow_run.id` from a `workflow_run` event payload, when the push started that run: a run
 * that itself followed another run, or a dispatch or a schedule, was not created at push time.
 */
function followedRunId(payload: string | undefined): number | null {
  const run = followedRun(payload);
  if (!run || !("event" in run) || typeof run.event !== "string" || !PUSH_EVENTS.has(run.event))
    return null;
  const id = "id" in run ? run.id : null;
  return typeof id === "number" ? runId(String(id)) : null;
}

/** The id of the run the push started (`GitContext.ciRunId`), or null when this run has none. */
async function pushRunId(opts: GitOptions): Promise<number | null> {
  const { env } = opts;
  const event = env.GITHUB_EVENT_NAME ?? "";
  if (PUSH_EVENTS.has(event)) return runId(env.GITHUB_RUN_ID);
  if (event !== "workflow_run" || !env.GITHUB_EVENT_PATH) return null;
  return followedRunId(await (opts.readEvent ?? readFileText)(env.GITHUB_EVENT_PATH));
}

/** `--branch`, else CI's env (a PR build is checked out detached), else HEAD's branch name. */
async function branchName(opts: GitOptions): Promise<string> {
  const { cwd, env } = opts;
  const branch =
    opts.branch ||
    env.GITHUB_HEAD_REF ||
    env.GITHUB_REF_NAME ||
    (await git(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]));
  if (!branch) throw new UsageError("HEAD is detached: pass --branch NAME");
  return branch;
}

/** The merge-base with the base branch, preferring the remote's copy; null when neither is here. */
async function mergeBase(opts: GitOptions): Promise<string | null> {
  const { cwd, baseBranch } = opts;
  const found: { base?: string } = {};
  await inOrder([`origin/${baseBranch}`, baseBranch], async (ref) => {
    if (!(await git(cwd, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]))) return true;
    const base = await git(cwd, ["merge-base", "HEAD", ref]);
    if (!base) return true;
    found.base = base;
    return false;
  });
  if (found.base) return found.base;
  const doing = opts.command === "check" ? "checking" : "uploading";
  opts.warn(
    `warning: no merge-base with ${baseBranch} (not in this checkout, or a shallow clone); ${doing} without one`,
  );
  return null;
}

/** Read the commit, branch, merge-base with the base branch and ancestor list from the local checkout. */
export async function gitContext(opts: GitOptions): Promise<GitContext> {
  const commitSha = await git(opts.cwd, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!commitSha)
    throw new UploadError(
      `${opts.command ?? "upload"} needs a git checkout with a commit: ${opts.cwd}`,
    );
  const mergeBaseSha = await mergeBase(opts);
  // A baseline is a build of the base branch at or before the merge-base, so that is where the
  // list starts: first-parent follows main's own history (a squash or merge commit, not the
  // branch merged into it). Without one, HEAD's parents are all there is to offer.
  const log = await git(
    opts.cwd,
    mergeBaseSha
      ? ["rev-list", "--first-parent", `--max-count=${MAX_ANCESTORS + 1}`, mergeBaseSha]
      : ["rev-list", `--max-count=${HEAD_ANCESTORS + 1}`, "HEAD"],
  );
  return {
    commitSha,
    branch: await branchName(opts),
    mergeBaseSha,
    ancestorShas: (log ?? "").split("\n").filter(Boolean).slice(1),
    prNumber: opts.pr ?? prFromRef(opts.env.GITHUB_REF),
    ciRunId: await pushRunId(opts),
  };
}
