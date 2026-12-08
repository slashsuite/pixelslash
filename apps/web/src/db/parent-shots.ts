import { and, eq, inArray, isNotNull, isNull, lte, ne, or } from "drizzle-orm";
import { defaultBranchOf } from "./approved-earlier";
import type { PickFor, PickOptions } from "./baselines";
import { inChunks } from "./chunks";
import type { Db } from "./db";
import { heldShot, notSkippedFlaky } from "./markers";
import { builds } from "./schema";
import { buildShots } from "./schema-unchanged-shots";
import { amongBuilds, shotKey } from "./unchanged-shots";

/** The commits a build's baselines may come from: its merge-base and its ancestors, nearest first. */
export const commitsInReach = (build: PickFor): string[] =>
  [build.mergeBaseSha, ...build.ancestorShas].filter((sha): sha is string => sha !== null);

type Placed = { id: string; branch: string; commitSha: string; createdAt: Date };

/**
 * This branch's own shots first, then the rest by how near their commit is to the merge-base (the
 * list's order), and within one commit or one branch the newest build, then the newest shot. Every
 * pick takes the first row it meets, so this is the whole ranking.
 */
export function nearestFirst<T extends Placed>(rows: T[], build: PickFor): T[] {
  const commits = commitsInReach(build);
  const nearness = new Map(commits.map((sha, at) => [sha, at]));
  const near = (row: T) =>
    row.branch === build.branch ? -1 : (nearness.get(row.commitSha) ?? commits.length);
  return rows.toSorted(
    (a, b) =>
      near(a) - near(b) ||
      b.createdAt.getTime() - a.createdAt.getTime() ||
      b.id.localeCompare(a.id),
  );
}

/** Statement parameters besides the commit list in `parentShots`' WHERE (see `inChunks`). */
const OTHER_PARAMS = 15;

/**
 * The measured shots in reach on the branches this one may be stacked on (any but its own and the
 * default one), nearest first. Unlike the baseline candidates it holds the undecided and the
 * rejected ones. A build with no verdict yet counts only for a shot already rejected or carried; a
 * `ci` pick leaves it out, since its verdict may land during the upload.
 */
export async function parentShots(
  db: Db,
  build: PickFor,
  { decidedBy }: PickOptions,
  candidates: Placed[],
) {
  // No accepted shot of another branch can be picked but the default branch's: nothing to pass over.
  const others = new Set(candidates.map((row) => row.branch).filter((b) => b !== build.branch));
  if (others.size === 0) return [];
  const defaultBranch = await defaultBranchOf(db, build.projectId);
  if (defaultBranch === undefined || (others.size === 1 && others.has(defaultBranch))) return [];
  const verdict = inArray(builds.status, ["changes", "passed", "failed"]);
  const rows = await inChunks(commitsInReach(build), OTHER_PARAMS, (part) =>
    db
      .select({
        ...shotKey(buildShots),
        id: buildShots.id,
        branch: builds.branch,
        commitSha: builds.commitSha,
        createdAt: builds.createdAt,
        diffStatus: buildShots.diffStatus,
        reviewState: buildShots.reviewState,
        reviewedAt: buildShots.reviewedAt,
        carriedFrom: buildShots.carriedFrom,
      })
      .from(buildShots)
      .innerJoin(builds, eq(builds.id, buildShots.buildId))
      .where(
        and(
          amongBuilds(
            and(
              eq(builds.projectId, build.projectId),
              ne(builds.id, build.id),
              lte(builds.createdAt, build.createdAt),
              ne(builds.branch, build.branch),
              ne(builds.branch, defaultBranch),
              inArray(builds.commitSha, part),
              decidedBy && or(isNull(builds.decidedAt), lte(builds.decidedAt, decidedBy)),
            ),
          ),
          decidedBy
            ? verdict
            : or(
                verdict,
                eq(buildShots.reviewState, "rejected"),
                isNotNull(buildShots.carriedFrom),
              ),
          isNotNull(buildShots.diffStatus),
          heldShot(buildShots),
          notSkippedFlaky(buildShots, decidedBy),
        ),
      ),
  );
  return nearestFirst(rows, build);
}

type ParentShot = Awaited<ReturnType<typeof parentShots>>[number];

/**
 * What a parent branch's shot says of its older ones. True: they are passed over, since it matches
 * its own baseline and still holds a difference nobody accepted (it waits on a carried change, or
 * was rejected). Null: nothing, since it is a measured change nobody accepted, so the branch's next
 * shot says. With `decidedBy` (a `ci` project) a decision since then does not count yet, so the pick
 * is the one `POST /baselines` gave.
 */
export function openParent(shot: ParentShot, { decidedBy }: PickOptions): boolean | null {
  const late = decidedBy !== undefined && shot.reviewedAt !== null && shot.reviewedAt >= decidedBy;
  const accepted = shot.reviewState === "accepted" && !late;
  if (shot.diffStatus !== "unchanged") return accepted ? false : null;
  const carries = shot.carriedFrom !== null;
  return late ? carries : shot.reviewState === "rejected" || (carries && !accepted);
}
