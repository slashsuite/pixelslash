import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { and, asc, desc, eq, gt, inArray, isNotNull, lt, min, ne, or } from "drizzle-orm";
import type { Db } from "./db";
import { builds, projects } from "./schema";

/** What a render token's build is: its project, status, plan and age; null when there is no such build. */
export async function renderBuildRow(db: Db, buildId: string) {
  const [row] = await db
    .select({
      projectId: builds.projectId,
      status: builds.status,
      plan: builds.renderPlan,
      at: builds.createdAt,
    })
    .from(builds)
    .where(eq(builds.id, buildId));
  return row ?? null;
}

/**
 * The bundle builds still `uploading` that were opened between `after` and `before`, oldest first,
 * at most `limit` when one is given, with the org their bundle is stored under: what the server checks against the
 * renderer's queue (`reconcileRenderQueue`). Across every project: one renderer serves them all.
 */
export async function waitingBundleBuilds(
  db: Db,
  { after, before, limit }: { after: Date; before: Date; limit?: number },
): Promise<{ id: string; orgId: string }[]> {
  const rows = db
    .select({ id: builds.id, orgId: projects.orgId })
    .from(builds)
    .innerJoin(projects, eq(projects.id, builds.projectId))
    .where(
      and(
        eq(builds.status, "uploading"),
        isNotNull(builds.renderPlan),
        lt(builds.createdAt, before),
        gt(builds.createdAt, after),
      ),
    )
    .orderBy(asc(builds.createdAt));
  return limit === undefined ? rows : rows.limit(limit);
}

/**
 * Error a bundle build whose render failed, only while it is still uploading. False when it had
 * already moved on (its finalise landed first), so nothing else about it is touched.
 */
export async function errorRenderBuild(db: Db, buildId: string, message: string): Promise<boolean> {
  const changed = await db
    .update(builds)
    .set({ status: "errored", error: message })
    .where(and(eq(builds.id, buildId), eq(builds.status, "uploading")))
    .returning({ id: builds.id });
  return changed.length > 0;
}

/** What a superseded build's `error` says: the newer head, so the reader knows where to look. */
const supersededReason = (commitSha: string, prNumber: number) =>
  `superseded: commit ${commitSha.slice(0, 7)} of pull request #${prNumber} is a newer head, so this build was not rendered`;

/** The builds of pull request `prNumber` in the group of `projectId` (its root project and the root's subprojects), or null when there is no such project. */
async function onPullRequest(db: Db, projectId: string, prNumber: number) {
  const [project] = await db
    .select({ id: projects.id, parent: projects.parentProjectId })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!project) return null;
  const root = project.parent ?? project.id;
  const group = db
    .select({ id: projects.id })
    .from(projects)
    .where(or(eq(projects.id, root), eq(projects.parentProjectId, root)));
  return and(inArray(builds.projectId, group), eq(builds.prNumber, prNumber));
}

/**
 * A bundle build opened by an older CI run after a newer head was seen ends at once: a late build
 * of a run CI did not cancel in time. It is late when a build of the pull request, across the
 * project's group, is at another commit and has a higher `ciRunId` (any status, any kind). It then
 * ends `errored`, superseded by that head, before its bundle is sent, so it never reaches the
 * renderer. A build with no run id, or of a run against one with none, is not late: arrival then
 * orders heads, and this build is the newest to arrive.
 */
export async function endLateBundleBuild(
  db: Db,
  projectId: string,
  buildId: string,
  {
    commitSha,
    prNumber,
    ciRunId = null,
  }: { commitSha: string; prNumber: number | null; ciRunId?: number | null },
): Promise<void> {
  if (prNumber === null || ciRunId === null) return;
  const onPr = await onPullRequest(db, projectId, prNumber);
  if (!onPr) return;
  const [newer] = await db
    .select({ commitSha: builds.commitSha })
    .from(builds)
    .where(and(onPr, ne(builds.commitSha, commitSha), gt(builds.ciRunId, ciRunId)))
    .orderBy(desc(builds.ciRunId))
    .limit(1);
  if (newer) await errorRenderBuild(db, buildId, supersededReason(newer.commitSha, prNumber));
}

/**
 * A new head of a pull request makes the bundle builds of its older heads moot: they would render,
 * at minutes each, only for a commit nobody reviews, and the new head's builds wait behind them in
 * the renderer's queue. End `errored` every bundle build of the project's group (its root project
 * and the root's subprojects) on that pull request that is still `uploading` at an older head, and
 * return the ended ids.
 *
 * Older is by the CI run the push started: a waiting build is older when its `ciRunId` is lower
 * than the new build's. The client sends the id of the run the push started (a `pull_request` or
 * `push` run, or the run a `workflow_run` run follows when a push started it), which GitHub creates as the push comes in
 * and which survives a re-run; other triggers (a `workflow_dispatch`, a `schedule`) send none. So push A then B stays A older even when B's run uploads first, a late
 * build of A's run (one CI did not cancel in time) ends nothing of B's, and a force-push back to A
 * is a new run that ends B's. When either build has no run id (another CI, a local upload), it
 * falls back to arrival: a head is older when its first build on the pull request, in the group,
 * came before `commitSha`'s first. Git cannot say it (`ancestorShas` are the merge-base's, not
 * the head's). A client capture is never ended: its own
 * run sends its shots, and that run is CI's to cancel. Each update holds `uploading`, so a build
 * that finalised meanwhile stays as it is.
 */
export async function supersedeBundleBuilds(
  db: Db,
  projectId: string,
  {
    commitSha,
    prNumber,
    ciRunId = null,
  }: { commitSha: string; prNumber: number | null; ciRunId?: number | null },
): Promise<string[]> {
  if (prNumber === null) return [];
  const onPr = await onPullRequest(db, projectId, prNumber);
  if (!onPr) return [];
  const waiting = await db
    .select({ id: builds.id, commitSha: builds.commitSha, ciRunId: builds.ciRunId })
    .from(builds)
    .where(
      and(
        onPr,
        eq(builds.status, "uploading"),
        isNotNull(builds.renderPlan),
        ne(builds.commitSha, commitSha),
      ),
    );
  if (waiting.length === 0) return [];
  const shas = [...new Set([commitSha, ...waiting.map((b) => b.commitSha)])];
  const firsts = await db
    .select({ commitSha: builds.commitSha, at: min(builds.createdAt) })
    .from(builds)
    .where(and(onPr, inArray(builds.commitSha, shas)))
    .groupBy(builds.commitSha);
  const first = new Map(firsts.map((f) => [f.commitSha, f.at?.getTime() ?? Infinity]));
  const head = first.get(commitSha) ?? Infinity;
  const older = (b: { commitSha: string; ciRunId: number | null }) =>
    b.ciRunId !== null && ciRunId !== null
      ? b.ciRunId < ciRunId
      : (first.get(b.commitSha) ?? Infinity) < head;
  const error = supersededReason(commitSha, prNumber);
  const ended: string[] = [];
  await inOrder(waiting, async (b) => {
    if (!older(b)) return true;
    if (await errorRenderBuild(db, b.id, error)) ended.push(b.id);
    return true;
  });
  return ended;
}
