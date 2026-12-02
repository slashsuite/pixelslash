import { eq } from "drizzle-orm";
import { holdsChange } from "#/lib/snapshot-groups";
import type { Db } from "./db";
import { buildShots } from "./schema-unchanged-shots";

type Status = typeof buildShots.$inferSelect.diffStatus;

const kindOf = (diffStatus: Status, mainDiffStatus: Status): ChangedShot["kind"] =>
  diffStatus === "new" || (diffStatus !== "changed" && mainDiffStatus === "new")
    ? "new"
    : "changed";

/** A shot that holds a change, for a place that links to it (the PR comment, PS-82). */
export type ChangedShot = {
  id: string;
  name: string;
  viewport: string;
  theme: string;
  /** `new` is a shot with nothing to compare against, or one carrying a change new on main (PS-284). */
  kind: "changed" | "new";
  changedPixels: number;
  /** Blocks that moved with their content intact: not in `changedPixels`. */
  movedBlocks: number;
};

/**
 * The build's shots that hold a change, the most changed first: by changed pixels, with shots that
 * have no measurement against a baseline (new ones) after the measured, by name. Decided shots
 * count too: the comment says where the build changed, not what is still open.
 */
export async function mostChangedShots(
  db: Db,
  buildId: string,
  limit: number,
): Promise<ChangedShot[]> {
  const rows = await db
    .select({
      id: buildShots.id,
      name: buildShots.name,
      viewport: buildShots.viewport,
      theme: buildShots.theme,
      diffStatus: buildShots.diffStatus,
      mainDiffStatus: buildShots.mainDiffStatus,
      diffResult: buildShots.diffResult,
      mainDiffResult: buildShots.mainDiffResult,
      carriedFrom: buildShots.carriedFrom,
      staleOf: buildShots.staleOf,
    })
    .from(buildShots)
    .where(eq(buildShots.buildId, buildId));
  return rows
    .filter(holdsChange)
    .map(
      ({ id, name, viewport, theme, diffStatus, mainDiffStatus, diffResult, mainDiffResult }) => {
        const result = diffStatus === "changed" ? diffResult : mainDiffResult;
        return {
          id,
          name,
          viewport,
          theme,
          kind: kindOf(diffStatus, mainDiffStatus),
          changedPixels: result?.changedPixels ?? 0,
          movedBlocks: result?.regions.filter((r) => r.kind === "moved").length ?? 0,
        };
      },
    )
    .toSorted(
      (a, b) =>
        b.changedPixels - a.changedPixels ||
        b.movedBlocks - a.movedBlocks ||
        a.name.localeCompare(b.name) ||
        a.viewport.localeCompare(b.viewport),
    )
    .slice(0, limit);
}
