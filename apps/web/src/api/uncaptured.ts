import type { NewBuild } from "#/db/builds";
import type { Project } from "#/db/orgs";
import { reuseBuild } from "#/db/reuse-build";
import { projectOf } from "#/diff/build-writes";
import { syncCheckRuns } from "#/github/check-run";
import { skippedBuild } from "./build-target";
import { type Ctx, fail, json } from "./endpoint";
import { supersedeOlderHeads } from "./render";
import { BadRequest, object, sha } from "./validate";

/** The builds a client opens with no shot to send: a skipped run, and one that reuses a build. */

/** `skipped: true`: the build stands for a run that captured nothing on purpose. */
export function skippedOf(body: unknown): boolean {
  const skipped = object(body, "body").skipped;
  if (skipped !== undefined && typeof skipped !== "boolean")
    throw new BadRequest("skipped must be a boolean");
  return skipped === true;
}

/** `reuseCommit`: the commit whose passed build this one takes its shots from; absent is null. */
export function reuseCommitOf(body: unknown): string | null {
  const { reuseCommit } = object(body, "body");
  return reuseCommit === undefined ? null : sha(reuseCommit, "reuseCommit");
}

/** The build already at the commit, else a `passed` one with no shots. */
export async function startSkipped(ctx: Ctx, project: Project, input: NewBuild): Promise<Response> {
  const made = await skippedBuild(ctx.db, project.id, input);
  await supersedeOlderHeads(ctx, project, input);
  if (made.skipped && ctx.checkRuns)
    await syncCheckRuns({ db: ctx.db, ...ctx.checkRuns }, [made.id]);
  return json({ ...made, diffLocation: project.diffLocation }, made.skipped ? 201 : 200);
}

/**
 * The default branch's build of a commit whose files an earlier build already passed with,
 * answered `passed` at once. A 409 says why there is none, and the client captures.
 */
export async function startReused(
  ctx: Ctx,
  project: Project,
  input: NewBuild,
  reuseCommit: string,
): Promise<Response> {
  const { defaultBranch } = await projectOf(ctx.db, { projectId: project.id });
  if (input.branch !== defaultBranch)
    throw new BadRequest(`reuseCommit is for a build of ${defaultBranch}, the default branch`);
  const made = await reuseBuild(ctx.db, project.id, input, reuseCommit);
  if ("refused" in made) return fail(409, made.refused);
  if (ctx.checkRuns) await syncCheckRuns({ db: ctx.db, ...ctx.checkRuns }, [made.id]);
  return json({ id: made.id, status: "passed", diffLocation: project.diffLocation }, 201);
}
