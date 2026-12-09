import { clipRects } from "@slashsuite/pixelslash-engine/ignore-mask";
import { defaultBranchOf } from "./approved-earlier";
import { baselineOf } from "./baseline-of";
import {
  type BaselineSnapshot,
  type Baselines,
  type PickFor,
  type PickOptions,
  type SnapshotKey,
  snapshotKeyOf,
} from "./baselines";
import type { Db } from "./db";
import { passesOwnAreas } from "./masked-match";

type Placed = BaselineSnapshot & { branch: string };

/**
 * `Baselines.behindArea`, from main's pick per key and the accepted candidates, nearest first. Empty
 * on the default branch, with no known default branch, and with `decidedBy`: a `ci` project's shots
 * are measured by its CI job against the one pick it was given.
 */
export async function behindAreas(
  db: Db,
  build: PickFor,
  { decidedBy }: PickOptions,
  { picks, accepted }: { picks: Map<string, Placed>; accepted: Placed[] },
): Promise<Baselines["behindArea"]> {
  const behind: Baselines["behindArea"] = new Map();
  const withArea = [...picks].filter(([, pick]) => pick.ignore.length > 0);
  if (decidedBy || withArea.length === 0) return behind;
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

const sameBytes = (a: Shot, b: Shot) =>
  a.imageKey === b.imageKey || (a.imageSha256 !== null && a.imageSha256 === b.imageSha256);

/** Whether `main` declares an area, inside both images, that `shot` does not. An unknown size clips nothing. */
function declaresMore(main: Shot, shot: Shot): boolean {
  const [a, b] = [main.imageSize, shot.imageSize];
  const overlap =
    a && b
      ? { width: Math.min(a.width, b.width), height: Math.min(a.height, b.height) }
      : { width: Infinity, height: Infinity };
  return passesOwnAreas(
    clipRects(main.ignore, overlap.width, overlap.height),
    shot.ignore,
    overlap,
  );
}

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
  const pick = main.get(key);
  if (!pick || !behindArea.has(key) || sameBytes(pick, shot) || !declaresMore(pick, shot))
    return pick;
  return behindArea.get(key);
}
