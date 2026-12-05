import { and, asc, eq, lt, ne } from "drizzle-orm";
import { DAY_MS } from "#/lib/retention";
import type { Db } from "./db";
import { effectiveDefaultBranch, parentJoin, parentProjects } from "./effective";
import type { Candidate, RetentionOptions, Window } from "./retention";
import { builds, projects } from "./schema";

/** Which builds are past a retention window (`retention.ts`). */

/** The builds past `cutoff` on the default branch (`main`) or off it. */
export async function pastWindow(db: Db, window: Window, cutoff: Date): Promise<Candidate[]> {
  const rows = await db
    .select({
      id: builds.id,
      projectId: builds.projectId,
      orgId: projects.orgId,
      branch: builds.branch,
      createdAt: builds.createdAt,
    })
    .from(builds)
    .innerJoin(projects, eq(projects.id, builds.projectId))
    .leftJoin(parentProjects, parentJoin)
    .where(
      and(
        lt(builds.createdAt, cutoff),
        window === "main"
          ? eq(builds.branch, effectiveDefaultBranch())
          : ne(builds.branch, effectiveDefaultBranch()),
      ),
    )
    .orderBy(asc(builds.createdAt), asc(builds.id));
  return rows.map((row) => Object.assign(row, { window }));
}

/**
 * The builds off the default branch past their org's window: the org's own (`orgDays`) when it has
 * one, else the global `days`. One query, at the newest of the cutoffs, then each row against its
 * own org's; a row whose org has no window stays.
 */
export async function pastBranchWindows(db: Db, options: RetentionOptions): Promise<Candidate[]> {
  const orgDays = options.orgDays ?? new Map<string, number>();
  const all = [...orgDays.values(), ...(options.days === undefined ? [] : [options.days])];
  if (all.length === 0) return [];
  const cutoffOf = (days: number) => options.now.getTime() - days * DAY_MS;
  const rows = await pastWindow(db, "branch", new Date(cutoffOf(Math.min(...all))));
  return rows.filter((row) => {
    const days = orgDays.get(row.orgId) ?? options.days;
    return days !== undefined && row.createdAt.getTime() < cutoffOf(days);
  });
}
