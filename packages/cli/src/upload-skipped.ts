import {
  type SkippedOptions,
  type UploadDeps,
  UsageError,
  uploadReused,
  uploadSkipped,
} from "@slashsuite/pixelslash-engine";
import { prNumber, readFlagPairs } from "./args.ts";
import { uploadProgress } from "./failure.ts";
import type { Io } from "./run.ts";
import { UPLOAD_FLAGS, type UploadFlags, failedUpload, resolveTarget } from "./upload.ts";

type Opened = { said: string; buildId: string; git: { commitSha: string; branch: string } };

/** Open a build that sends no shot, and print what it is. */
async function uncapturedRun(
  rest: string[],
  io: Io,
  deps: UploadDeps,
  open: (opts: SkippedOptions, deps: UploadDeps) => Promise<Opened>,
): Promise<number> {
  const flags: UploadFlags = readFlagPairs(rest, UPLOAD_FLAGS);
  const cwd = deps.cwd ?? process.cwd();
  try {
    const target = await resolveTarget(flags, deps, cwd);
    const { said, buildId, git } = await open(
      {
        server: target.server,
        token: target.token,
        projectId: target.projectId,
        subproject: target.subproject,
        git: { cwd, baseBranch: target.baseBranch, branch: flags.branch, pr: prNumber(flags.pr) },
      },
      { ...deps, warn: (m) => io.stderr.write(`${m}\n`) },
    );
    io.stdout.write(`pixelslash: ${said}\n`);
    io.stdout.write(`build: ${buildId} (${git.commitSha.slice(0, 7)} on ${git.branch})\n`);
    return 0;
  } catch (e) {
    throw failedUpload(e, uploadProgress());
  }
}

/**
 * `pixelslash upload --skipped`: this commit captured nothing on purpose (a task cache skipped the
 * capture), so the server records a passed build with no shots and the commit still gets its
 * PixelSlash status. No DIR, no shot, no baseline change.
 */
export const uploadSkippedRun = (rest: string[], io: Io, deps: UploadDeps): Promise<number> =>
  uncapturedRun(rest, io, deps, async (opts, d) => {
    const { recorded, ...opened } = await uploadSkipped(opts, d);
    const said = recorded
      ? "recorded a skipped run (no shots)"
      : "this commit already has a build; nothing recorded";
    return { ...opened, said };
  });

/**
 * `pixelslash upload --reuse COMMIT`: HEAD holds the files of a commit whose build passed (a merged
 * pull request's head), so that build's shots become the default branch's baselines. No DIR.
 */
export async function uploadReusedRun(
  commit: string | undefined,
  rest: string[],
  io: Io,
  deps: UploadDeps,
): Promise<number> {
  if (!commit || commit.startsWith("--")) throw new UsageError("--reuse needs a COMMIT");
  return uncapturedRun(rest, io, deps, async (opts, d) => {
    const { reused, ...opened } = await uploadReused(opts, commit, d);
    return { ...opened, said: `reused the build of ${reused.slice(0, 7)} (no shots sent)` };
  });
}
