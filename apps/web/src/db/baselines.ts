import { type SQL, and, eq, inArray, isNull, lte, ne, or } from "drizzle-orm";
import type { Db } from "./db";
import type { Build } from "./builds";
import { pixelsOf } from "./approved-earlier";
import { baselineOf } from "./baseline-of";
import { inChunks } from "./chunks";
import { behindAreas, mainFor } from "./main-for";
import { heldShot, notSkippedFlaky, skipsFlaky } from "./markers";
import { asItStood, pickable, verdictColumns } from "./late-rejections";
import { commitsInReach, nearestFirst, openParent, parentShots } from "./parent-shots";
import { pastRejectedMatches } from "./rejected-matches";
import { builds, type FlakyPolicy, type IgnoreRect } from "./schema";
import { buildShots } from "./schema-unchanged-shots";
import { amongBuilds } from "./unchanged-shots";

/**
 * Baseline selection (ob 1470, ob 1712), with no git access: the CLI uploads the merge-base and
 * the ancestor SHAs, and the server picks, per shot key:
 *
 * 1. The same branch's previous shot, reviewed or not: the newest earlier build of this branch
 *    that holds the key and was not rejected. A re-run of one commit is therefore 0 changed, and
 *    the shot carries forward after a rebase or an amend too, as long as main's shot for the key
 *    is still the one that previous shot was measured against (`mainMoved`). Once main has moved
 *    on, the previous shot shows main's own change as the branch's, so the key takes rule 2. A
 *    rejected masked match takes the branch's older shots of its key out (`pastRejectedMatches`).
 * 2. Else the shot in the accepted build at the nearest of the merge-base and its ancestors (the
 *    CLI sends up to 200, so a project that CI skipped for a long stretch of main still finds its
 *    last build; ob 1788). Within one commit, the newest build. Nothing newer than the merge-base
 *    is ever in the list, so nothing newer is picked. A branch stacked on another passes over that
 *    branch's shots of a key while it holds an open one (`pastOpenParents`), here and in `main`.
 *
 * A previous shot whose change is still undecided is not an accepted image, so it is a baseline
 * only for an unchanged shot, which then carries the open change (`carried_from`). A shot that
 * differs from it is measured against rule 2's accepted shot instead, so accepting it never
 * approves a change nobody was shown. A build that was rejected never feeds a baseline. On the
 * project's default branch every shot is accepted, so rule 1 there is the rule it always had.
 *
 * Rule 1 compares with the previous shot only, so it cannot see a difference from main that the
 * previous build did not carry; `diff/open-vs-main.ts` carries that after the fact (PS-284).
 */

/** The fields of a shot this module reads; a whole row would drag the blobs' JSON along. */
export type BaselineSnapshot = {
  id: string;
  name: string;
  platform: string;
  browser: string;
  viewport: string;
  theme: string;
  ignore: IgnoreRect[];
  envFingerprint: string;
  imageKey: string;
  /** The image's sha256 and size from upload (ob 1948); null on a shot that predates them. */
  imageSha256: string | null;
  imageSize: { width: number; height: number } | null;
};

/** The identity a shot is diffed under: name + the fixed variant. */
export type SnapshotKey = Pick<
  BaselineSnapshot,
  "name" | "platform" | "browser" | "viewport" | "theme"
>;

export function snapshotKeyOf(shot: SnapshotKey): string {
  return JSON.stringify([shot.name, shot.platform, shot.browser, shot.viewport, shot.theme]);
}

export type Baseline = {
  /** The shot this one is compared against first. */
  shot: BaselineSnapshot;
  /**
   * Set when `shot` holds an undecided change: the id of the shot that holds it. An identical
   * shot carries it; a different one is compared against `accepted` instead.
   */
  carry: string | null;
  /** The accepted shot at the nearest commit in reach; read only when `carry` is set. Missing is `new`. */
  accepted: BaselineSnapshot | undefined;
};

export type Baselines = {
  /** Shot key → what this build's shot is compared against. A missing key is `new`. */
  byKey: Map<string, Baseline>;
  /** Shots the baseline build had and this one does not: removed, and never blocking. */
  removed: BaselineSnapshot[];
  /**
   * Shot key → the shot the branch is measured against for its final review (ob 1723): the
   * accepted shot of another branch at the nearest commit in reach, so of main at the merge-base. Unlike `byKey`
   * it never takes this branch's own shots, accepted or not. A missing key is `new` against main.
   * What one shot is measured against is `mainFor`'s answer, which starts from this pick.
   */
  main: Map<string, BaselineSnapshot>;
  /**
   * The keys whose `main` pick is on a branch other than the default one and declares an ignore area
   * → the default branch's nearest accepted shot, undefined when it holds none. Read by `mainFor`.
   */
  behindArea: Map<string, BaselineSnapshot | undefined>;
  /**
   * The keys whose pick is the branch's own previous shot while `main`'s pick, asked of directly
   * rather than through `mainFor`, has moved under it: the branch was rebased onto another branch's
   * accepted shot that declares an ignore area. `baselineFor` measures a shot against that pick when
   * `mainFor` gives it for the shot. Absent is none.
   */
  ownMoved?: Set<string>;
};

/** What the pick reads of the build it picks for; the read-only baselines endpoint makes one up. */
export type PickFor = Pick<
  Build,
  "id" | "projectId" | "createdAt" | "branch" | "mergeBaseSha" | "ancestorShas"
>;

const emptyBaselines = (): Baselines => ({
  byKey: new Map(),
  removed: [],
  main: new Map(),
  behindArea: new Map(),
  ownMoved: new Set(),
});

type Candidate = BaselineSnapshot & {
  branch: string;
  buildId: string;
  commitSha: string;
  createdAt: Date;
  buildStatus: string;
  diffStatus: string | null;
  reviewState: string;
  /** Accepted since a `ci` pick's cutoff, in a build rejected since then too (`asItStood`). */
  acceptedLate: boolean;
  flakeId: string | null;
  flakyPolicy: FlakyPolicy | null;
  carriedFrom: string | null;
  /** The main shot this one was measured against (ob 1723), and that result; both null when it was not. */
  mainBaselineKey: string | null;
  mainDiffStatus: string | null;
};

const acceptedShot = (row: Candidate) => row.reviewState === "accepted" && !row.acceptedLate;

/** Accepted for a baseline from any build: the build passed, or this one shot was accepted. */
const acceptedRow = (row: Candidate) => row.buildStatus === "passed" || acceptedShot(row);

/** A shot whose change nobody has decided yet: a baseline only for an identical shot. */
const openRow = (row: Candidate) =>
  row.reviewState === "pending" && (row.diffStatus === "changed" || row.carriedFrom !== null);

/**
 * A shot its own build measured, or one accepted as it is (PS-282): a row with no result that
 * nobody accepted (a branch shot from another environment, or a run that lost its write) was
 * compared with nothing, so it would hand the next build a baseline that hides what was open.
 * The default branch accepts its re-baseline shots, so a new environment still becomes the baseline.
 * Nor is a skipped flaky shot that only an accept which does not count yet let in (`notSkippedFlaky`).
 */
const measuredRow = (row: Candidate) =>
  (row.diffStatus !== null || acceptedShot(row)) && !(row.acceptedLate && skipsFlaky(row));

/** Statement parameters besides the commit list in `queryCandidates`' WHERE (see `inChunks`). */
const OTHER_PARAMS = 17;

/**
 * Every shot that may be a baseline: an accepted one (see `acceptedRow`; the default branch
 * auto-accepts, so a squash-merged build there counts), or any shot of this branch. Only from a
 * build that was not rejected, and never one with no result (see `measuredRow`). The commit list can outgrow D1's parameter cap, so it is read in
 * parts and merged; `nearestFirst` then puts the rows in the order the picks walk them.
 */
async function queryCandidates(db: Db, build: PickFor, options: PickOptions): Promise<Candidate[]> {
  const read = (reach: SQL | undefined) =>
    db
      .select({
        // A row-less shot's pixels are its base's, and a baseline names a real row.
        id: buildShots.sourceId,
        buildId: buildShots.buildId,
        name: buildShots.name,
        platform: buildShots.platform,
        browser: buildShots.browser,
        viewport: buildShots.viewport,
        theme: buildShots.theme,
        ignore: buildShots.ignore,
        envFingerprint: buildShots.envFingerprint,
        imageKey: buildShots.imageKey,
        imageSha256: buildShots.imageSha256,
        imageSize: buildShots.imageSize,
        branch: builds.branch,
        commitSha: builds.commitSha,
        createdAt: builds.createdAt,
        buildStatus: builds.status,
        diffStatus: buildShots.diffStatus,
        reviewState: buildShots.reviewState,
        carriedFrom: buildShots.carriedFrom,
        mainBaselineKey: buildShots.mainBaselineKey,
        mainDiffStatus: buildShots.mainDiffStatus,
        ...verdictColumns(buildShots),
      })
      .from(buildShots)
      .innerJoin(builds, eq(builds.id, buildShots.buildId))
      .where(
        and(
          amongBuilds(
            and(
              eq(builds.projectId, build.projectId),
              ne(builds.id, build.id),
              // A build created after this one cannot be its baseline.
              lte(builds.createdAt, build.createdAt),
              pickable(db, options.decidedBy),
              options.decidedBy &&
                or(isNull(builds.decidedAt), lte(builds.decidedAt, options.decidedBy)),
              // The reach filter belongs in SQL: the same 128 MB isolate that runs the diff has no
              // business reading every accepted shot the project has ever held.
              reach,
            ),
          ),
          or(
            // A `failed` build is here only as `pickable` let it in, whole, for `asItStood`.
            inArray(builds.status, ["passed", "failed"]),
            eq(buildShots.reviewState, "accepted"),
            eq(builds.branch, build.branch),
          ),
          // A removed row is a marker, not an image of that build: it can never be a baseline.
          heldShot(buildShots),
          // A flaky shot its config skips is never a baseline unless a reviewer accepted it (ob 1724).
          notSkippedFlaky(buildShots),
        ),
      );
  const own = await read(eq(builds.branch, build.branch));
  const others = await inChunks(commitsInReach(build), OTHER_PARAMS, (part) =>
    read(and(ne(builds.branch, build.branch), inArray(builds.commitSha, part))),
  );
  return nearestFirst(asItStood([...own, ...others], options.decidedBy).filter(measuredRow), build);
}

const keyOnBranch = (row: SnapshotKey & { branch: string }) =>
  JSON.stringify([row.branch, snapshotKeyOf(row)]);

/**
 * The candidates less the branches passed over: when a branch this one may be stacked on still holds
 * an open shot of a key (`openParent`, asked of its shots nearest first), its older shots of the key
 * would hide what is open, so none of them is picked and the next branch's is. Each branch answers
 * for itself: in a stack of three, the middle one's open shot does not clear the first's.
 */
async function pastOpenParents(
  db: Db,
  build: PickFor,
  options: PickOptions,
  candidates: Candidate[],
): Promise<Candidate[]> {
  const open = new Map<string, boolean>();
  for (const shot of await parentShots(db, build, options, candidates)) {
    const key = keyOnBranch(shot);
    const says = open.has(key) ? null : openParent(shot, options);
    if (says !== null) open.set(key, says);
  }
  return candidates.filter((row) => open.get(keyOnBranch(row)) !== true);
}

/** In `nearestFirst`'s order: a same-branch shot outranks any other, then the nearest commit's. */
function pickAccepted(candidates: Candidate[]): Map<string, Candidate> {
  const picked = new Map<string, Candidate>();
  for (const row of candidates) {
    const key = snapshotKeyOf(row);
    if (acceptedRow(row) && !picked.has(key)) picked.set(key, row);
  }
  return picked;
}

/** In `nearestFirst`'s order, from other branches only: what the branch changes against main (see `Baselines.main`). */
const pickMain = (candidates: Candidate[], build: PickFor): Map<string, Candidate> =>
  pickAccepted(candidates.filter((row) => row.branch !== build.branch));

/**
 * One key's pick: main's shot once main has moved under the branch, else rule 1, else rule 2. Whether
 * it moved is asked of main's shot for the previous shot (`mainFor`), the one that was measured
 * against; no such shot is not a move.
 */
function pickOne(
  prior: Candidate | undefined,
  held: Candidate | undefined,
  onMain: BaselineSnapshot | undefined,
  moved: (prior: Candidate) => boolean,
): Baseline | null {
  if (prior && onMain && moved(prior)) return { shot: onMain, carry: null, accepted: onMain };
  const fallback = held && baselineOf(held);
  if (prior) {
    const carry = openRow(prior) ? (prior.carriedFrom ?? prior.id) : null;
    return { shot: baselineOf(prior), carry, accepted: fallback };
  }
  return fallback ? { shot: fallback, carry: null, accepted: fallback } : null;
}

function pick(
  candidates: Candidate[],
  build: PickFor,
  mains: Pick<Baselines, "main" | "behindArea">,
  movedFrom: (prior: Candidate, main: BaselineSnapshot | undefined) => boolean,
): Pick<Baselines, "byKey" | "ownMoved"> {
  const { main } = mains;
  const moved = (prior: Candidate) => movedFrom(prior, mainFor(mains, prior));
  const accepted = pickAccepted(candidates);
  const previous = new Map<string, Candidate>();
  for (const row of candidates) {
    const key = snapshotKeyOf(row);
    if (row.branch === build.branch && !previous.has(key)) previous.set(key, row);
  }
  const picked = new Map<string, Baseline>();
  const ownMoved = new Set<string>();
  for (const key of new Set([...accepted.keys(), ...previous.keys()])) {
    const prior = previous.get(key);
    const one = pickOne(prior, accepted.get(key), main.get(key), moved);
    if (one) picked.set(key, one);
    if (prior && one?.shot.id === prior.id && movedFrom(prior, main.get(key))) ownMoved.add(key);
  }
  return { byKey: picked, ownMoved };
}

/**
 * Whether a main shot for a key has moved on since the branch's previous shot was measured against
 * main (PS-562, PS-703): a branch built again after main moved, rebased or not, would otherwise be
 * compared with an image of the old main and show main's own change as its own. The same bytes
 * under another key (main captured again at a later commit) have not moved. A previous shot with no
 * main result (one measured before ob 1723, or one the budget left) gives no evidence, so it keeps
 * rule 1; one that was new against main has moved once main holds the key.
 */
async function mainMovedTest(
  db: Db,
  candidates: Candidate[],
  build: PickFor,
): Promise<(prior: Candidate, main: BaselineSnapshot | undefined) => boolean> {
  // Only the branch's previous shot per key is ever asked about (`pick`).
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const row of candidates) {
    if (row.branch !== build.branch || seen.has(snapshotKeyOf(row))) continue;
    seen.add(snapshotKeyOf(row));
    if (row.mainBaselineKey !== null) keys.push(row.mainBaselineKey);
  }
  const hashes = keys.length > 0 ? await pixelsOf(db, keys) : new Map<string, string>();
  return (prior, main) => {
    if (!main) return false;
    if (prior.mainBaselineKey === null) return prior.mainDiffStatus === "new";
    if (prior.mainBaselineKey === main.imageKey) return false;
    const was = hashes.get(prior.mainBaselineKey);
    return !was || was !== main.imageSha256;
  };
}

/** The build whose set of shots decides what was removed: the branch's previous one, else the accepted one at the nearest commit in reach. */
function primaryBuild(build: PickFor, candidates: Candidate[]): string | null {
  const onBranch = candidates.find((row) => row.branch === build.branch);
  return (onBranch ?? candidates.find(acceptedRow))?.buildId ?? null;
}

async function removedSince(
  db: Db,
  baselineBuildId: string | null,
  keys: Set<string>,
): Promise<BaselineSnapshot[]> {
  if (!baselineBuildId) return [];
  const rows = await db
    .select({
      // A row-less shot is held too (not removed); its marker would name its base's row.
      id: buildShots.sourceId,
      name: buildShots.name,
      platform: buildShots.platform,
      browser: buildShots.browser,
      viewport: buildShots.viewport,
      theme: buildShots.theme,
      ignore: buildShots.ignore,
      envFingerprint: buildShots.envFingerprint,
      imageKey: buildShots.imageKey,
      imageSha256: buildShots.imageSha256,
      imageSize: buildShots.imageSize,
    })
    .from(buildShots)
    .where(and(eq(buildShots.buildId, baselineBuildId), heldShot(buildShots)));
  return rows.filter((row) => !keys.has(snapshotKeyOf(row)));
}

/** A shot as `baselineFor` reads it: its key and environment, and its areas and bytes when known. */
export type PickedShot = SnapshotKey & { envFingerprint: string } & {
  [K in "ignore" | "imageKey" | "imageSha256" | "imageSize"]?: BaselineSnapshot[K] | undefined;
};

/**
 * `main`'s pick, when the branch was rebased onto it (`Baselines.ownMoved`) and `mainFor` gives it
 * for this shot, which declares the pick's area or has its bytes: the shot then is the pick's, and
 * comparing it with the branch's previous shot would ask again about the change the pick accepted.
 * Undefined for a shot whose areas or bytes are not known, and for one from another environment.
 */
function rebasedOnto(baselines: Baselines, shot: PickedShot): BaselineSnapshot | undefined {
  const raw = baselines.main.get(snapshotKeyOf(shot));
  const { ignore, imageKey, imageSha256, imageSize } = shot;
  if (!raw || !baselines.ownMoved?.has(snapshotKeyOf(shot))) return undefined;
  if (raw.envFingerprint !== shot.envFingerprint) return undefined;
  if (!ignore || imageKey === undefined || imageSha256 === undefined || imageSize === undefined)
    return undefined;
  const known = { ...shot, ignore, imageKey, imageSha256, imageSize };
  return mainFor(baselines, known) === raw ? raw : undefined;
}

/**
 * What one shot is compared against: the pick, unless that was rendered in another environment and
 * main's accepted shot was rendered in the shot's own (PS-282). A branch whose previous build came
 * from an old environment is then measured once main is captured in the new one, rather than
 * asking for a re-baseline, and having no verdict, on every build after. An undecided change in
 * the old environment cannot be carried by a shot from the new one, so main's shot is measured
 * against plainly: a change still there is shown again.
 */
export function baselineFor(baselines: Baselines, shot: PickedShot): Baseline | undefined {
  const key = snapshotKeyOf(shot);
  const rebased = rebasedOnto(baselines, shot);
  if (rebased) return { shot: rebased, carry: null, accepted: rebased };
  const picked = baselines.byKey.get(key);
  if (!picked || picked.shot.envFingerprint === shot.envFingerprint) return picked;
  const main = baselines.main.get(key);
  if (main?.envFingerprint !== shot.envFingerprint) return picked;
  return { shot: main, carry: null, accepted: main };
}

/**
 * `decidedBy`: only builds decided by then (`decided_at`) are candidates. A `ci` project passes
 * its build's `createdAt`, so the pick `POST /baselines` gave the CLI is the one finalise makes,
 * even when a build it could pick reaches its verdict, a parent branch's unchanged shot is decided,
 * or an undecided shot it could pick is rejected (`asItStood`), during the upload. Two things can
 * still move the pick, which errors the build as a stale baseline: an accept of a shot (unless
 * its build is then rejected), and a rejection of a shot accepted before, whose row no longer holds
 * that accept.
 */
export type PickOptions = { decidedBy?: Date };

/** The options a build's pick takes: the `decidedBy` cutoff for a `ci` project, none for the server. */
export const pickOptions = (build: PickFor, ci: boolean): PickOptions =>
  ci ? { decidedBy: build.createdAt } : {};

export async function selectBaselines(
  db: Db,
  build: PickFor,
  keys: Set<string>,
  options: PickOptions = {},
): Promise<Baselines> {
  const candidates = await queryCandidates(db, build, options);
  if (candidates.length === 0) return emptyBaselines();
  const baselineBuildId = primaryBuild(build, candidates);
  const own = await pastRejectedMatches(db, build, options, candidates);
  const inPlay = await pastOpenParents(db, build, options, own);
  const picks = pickMain(inPlay, build);
  const main = new Map([...picks].map(([key, row]) => [key, baselineOf(row)]));
  const accepted = inPlay.filter(acceptedRow);
  const behindArea = await behindAreas(db, build, { picks, accepted });
  const movedFrom = await mainMovedTest(db, inPlay, build);
  return {
    ...pick(inPlay, build, { main, behindArea }, movedFrom),
    removed: await removedSince(db, baselineBuildId, keys),
    main,
    behindArea,
  };
}
