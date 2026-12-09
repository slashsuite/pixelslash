import { chooseMain } from "@slashsuite/pixelslash-engine/masked-match";
import { defaultBranchOf } from "./approved-earlier";
import { baselineOf } from "./baseline-of";
import {
  type BaselineSnapshot,
  type Baselines,
  type PickFor,
  type SnapshotKey,
  snapshotKeyOf,
} from "./baselines";
import type { Db } from "./db";

type Placed = BaselineSnapshot & { branch: string };

/**
 * `Baselines.behindArea`, from main's pick per key and the accepted candidates, nearest first. Empty
 * on the default branch and with no known default branch. A `ci` project's candidates are already
 * cut at `decidedBy`, so its default branch's shot is the one that stood when the build began.
 */
export async function behindAreas(
  db: Db,
  build: PickFor,
  { picks, accepted }: { picks: Map<string, Placed>; accepted: Placed[] },
): Promise<Baselines["behindArea"]> {
  const behind: Baselines["behindArea"] = new Map();
  const withArea = [...picks].filter(([, pick]) => pick.ignore.length > 0);
  if (withArea.length === 0) return behind;
  const defaultBranch = await defaultBranchOf(db, build.projectId);
  if (defaultBranch === undefined || defaultBranch === build.branch) return behind;
  const onDefault = accepted.filter((row) => row.branch === defaultBranch);
  // Farthest first, so the nearest shot of a key is the one left in the map.
  const nearest = new Map(onDefault.toReversed().map((row) => [snapshotKeyOf(row), row]));
  for (const [key, pick] of withArea) {
    const held = nearest.get(key);
    if (pick.branch !== defaultBranch) behind.set(key, held && baselineOf(held));
  }
  return behind;
}

type Shot = SnapshotKey &
  Pick<BaselineSnapshot, "ignore" | "imageKey" | "imageSha256" | "imageSize">;

/**
 * Main's shot for this shot: `Baselines.main`'s pick, unless that is another branch's and its ignore
 * area could hide a difference the shot does not ignore itself. Then it is the default branch's shot,
 * and undefined (`new` against main) when that holds none. It reads the declared areas, not a diff's
 * result, so the answer is the same before, during and after a run.
 */
export function mainFor(
  { main, behindArea }: Pick<Baselines, "main" | "behindArea">,
  shot: Shot,
): BaselineSnapshot | undefined {
  const key = snapshotKeyOf(shot);
  const behind = behindArea.has(key) ? { shot: behindArea.get(key) } : undefined;
  return chooseMain(main.get(key), behind, shot);
}
