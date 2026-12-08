import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import type { Db } from "./db";
import { NotReviewableError, statusOfBuild } from "./reviewable";
import { type Verdict, refreshBuildStatus } from "./verdict";

/** The builds a decision moved besides the decided one: one that is not at a verdict is left as it is. */
export async function refreshBuilds(db: Db, buildIds: string[]): Promise<void> {
  await inOrder(buildIds, async (buildId) => {
    await refreshBuildStatus(db, buildId);
    return true;
  });
}

/** The decided build's verdict. A build that left its verdict since the decision began is not reviewable. */
export async function refreshDecided(db: Db, buildId: string): Promise<Verdict> {
  const verdict = await refreshBuildStatus(db, buildId);
  if (verdict !== null) return verdict;
  const [row] = await statusOfBuild(db, buildId);
  throw new NotReviewableError(row?.status ?? "missing");
}
