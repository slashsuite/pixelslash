import { type SQL, and, eq, inArray, isNull, lte, ne, or } from "drizzle-orm";
import type { Db } from "./db";
import type { Build } from "./builds";
import { pixelsOf } from "./approved-earlier";
import { type Candidate, acceptedRow, imageBehind, openRow } from "./baseline-candidates";
import { inChunks } from "./chunks";
import { effectiveDefaultBranch, parentJoin, parentProjects } from "./effective";
import { heldShot, notSkippedFlaky } from "./markers";
import { builds, type IgnoreRect, projects } from "./schema";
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
 *    on, the previous shot shows main's own change as the branch's, so the key takes rule 2.
 * 2. Else the shot in the accepted build at the nearest of the merge-base and its ancestors (the
 *    CLI sends up to 200, so a project that CI skipped for a long stretch of main still finds its
 *    last build; ob 1788). Within one commit, the newest build. Nothing newer than the merge-base
 *    is ever in the list, so nothing newer is picked.
 *
 * A previous shot whose change is still undecided is not an accepted image, so it is a baseline
 * only for an unchanged shot, which then carries the open change (`carried_from`). A shot that
 * differs from it, or that is unchanged against rule 2's accepted shot too, is measured against
 * that accepted shot instead (`diff/diff-one.ts`), so accepting a shot never approves a change
 * nobody was shown and a shot back at the accepted image waits on nothing. A branch's unchanged
 * shot with nothing open is not the baseline while the image it was measured against is in reach:
 * that image is, or main's shot when it was main's (`imageBehind`), so a change that comes back is
 * shown again. The project's default branch keeps rule 1 as written: its previous shot is the
 * baseline, an open flake or not. A build that was rejected never feeds a baseline.
 *
 * Rule 1 compares with the previous shot only, so it cannot see a difference from main that the
 * previous build did not carry; `diff/open-vs-main.ts` carries that after the fact (PS-284). The
 * picks here are not changed by it.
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
   * Set when `shot` holds an undecided change: the id of the shot that holds it. A shot with the
   * same bytes carries it, and so does one unchanged against `shot` but not against `accepted`;
   * any other is stored against `accepted`.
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
   */
  main: Map<string, BaselineSnapshot>;
};

/** What the pick reads of the build it picks for; the read-only baselines endpoint makes one up. */
export type PickFor = Pick<
  Build,
  "id" | "projectId" | "createdAt" | "branch" | "mergeBaseSha" | "ancestorShas"
>;

const emptyBaselines = (): Baselines => ({ byKey: new Map(), removed: [], main: new Map() });

/**
 * A shot its own build measured, or one accepted as it is (PS-282): a row with no result that
 * nobody accepted (a branch shot from another environment, or a run that lost its write) was
 * compared with nothing, so it would hand the next build a baseline that hides what was open.
 * The default branch accepts its re-baseline shots, so a new environment still becomes the baseline.
 */
const measuredRow = (row: Candidate) => row.diffStatus !== null || row.reviewState === "accepted";

const baselineOf = ({
  id,
  name,
  platform,
  browser,
  viewport,
  theme,
  ignore,
  envFingerprint,
  imageKey,
  imageSha256,
  imageSize,
}: Candidate): BaselineSnapshot => ({
  id,
  name,
  platform,
  browser,
  viewport,
  theme,
  ignore,
  envFingerprint,
  imageKey,
  imageSha256,
  imageSize,
});

/** Statement parameters besides the commit list in `queryCandidates`' WHERE (see `inChunks`). */
const OTHER_PARAMS = 13;

/**
 * Every shot that may be a baseline: an accepted one (see `acceptedRow`; the default branch
 * auto-accepts, so a squash-merged build there counts), or any shot of this branch. Only from a
 * build that was not rejected, and never one with no result (see `measuredRow`). The commit list can outgrow D1's parameter cap, so it is read in
 * parts and merged; `order` then puts the rows in the order the picks walk them.
 */
async function queryCandidates(db: Db, build: PickFor, options: PickOptions): Promise<Candidate[]> {
  const commits = [build.mergeBaseSha, ...build.ancestorShas].filter(
    (sha): sha is string => sha !== null,
  );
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
        defaultBranch: effectiveDefaultBranch(),
        commitSha: builds.commitSha,
        createdAt: builds.createdAt,
        buildStatus: builds.status,
        diffStatus: buildShots.diffStatus,
        reviewState: buildShots.reviewState,
        carriedFrom: buildShots.carriedFrom,
        baselineSnapshotId: buildShots.baselineSnapshotId,
        mainBaselineKey: buildShots.mainBaselineKey,
        mainDiffStatus: buildShots.mainDiffStatus,
      })
      .from(buildShots)
      .innerJoin(builds, eq(builds.id, buildShots.buildId))
      .innerJoin(projects, eq(projects.id, builds.projectId))
      .leftJoin(parentProjects, parentJoin)
      .where(
        and(
          amongBuilds(
            and(
              eq(builds.projectId, build.projectId),
              ne(builds.id, build.id),
              // A build created after this one cannot be its baseline.
              lte(builds.createdAt, build.createdAt),
              inArray(builds.status, ["changes", "passed"]),
              options.decidedBy &&
                or(isNull(builds.decidedAt), lte(builds.decidedAt, options.decidedBy)),
              // The reach filter belongs in SQL: the same 128 MB isolate that runs the diff has no
              // business reading every accepted shot the project has ever held.
              reach,
            ),
          ),
          or(
            eq(builds.status, "passed"),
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
  const others = await inChunks(commits, OTHER_PARAMS, (part) =>
    read(and(ne(builds.branch, build.branch), inArray(builds.commitSha, part))),
  );
  return order([...own, ...others].filter(measuredRow), build, commits);
}

/**
 * This branch's own shots first, then the rest by how near their commit is to the merge-base (the
 * list's order), and within one commit or one branch the newest build, then the newest shot. Both
 * picks and `primaryBuild` take the first row they meet, so this is the whole ranking.
 */
function order(rows: Candidate[], build: PickFor, commits: string[]): Candidate[] {
  const nearness = new Map(commits.map((sha, at) => [sha, at]));
  const near = (row: Candidate) =>
    row.branch === build.branch ? -1 : (nearness.get(row.commitSha) ?? commits.length);
  return rows.toSorted(
    (a, b) =>
      near(a) - near(b) ||
      b.createdAt.getTime() - a.createdAt.getTime() ||
      b.id.localeCompare(a.id),
  );
}

/** In `order`'s order: a same-branch shot outranks any other, then the nearest commit's. */
function pickAccepted(candidates: Candidate[]): Map<string, Candidate> {
  const picked = new Map<string, Candidate>();
  for (const row of candidates) {
    const key = snapshotKeyOf(row);
    if (acceptedRow(row) && !picked.has(key)) picked.set(key, row);
  }
  return picked;
}

/** In `order`'s order, from other branches only: what the branch changes against main (see `Baselines.main`). */
function pickMain(candidates: Candidate[], build: PickFor): Map<string, BaselineSnapshot> {
  const picked = new Map<string, BaselineSnapshot>();
  for (const row of candidates) {
    const key = snapshotKeyOf(row);
    if (row.branch !== build.branch && acceptedRow(row) && !picked.has(key))
      picked.set(key, baselineOf(row));
  }
  return picked;
}

/** One key's pick from the branch's own previous shot, else the accepted one. */
function pickOne(
  prior: Candidate | undefined,
  fallback: BaselineSnapshot | undefined,
): Baseline | null {
  if (prior) {
    const carry = openRow(prior) ? (prior.carriedFrom ?? prior.id) : null;
    return { shot: baselineOf(prior), carry, accepted: fallback };
  }
  return fallback ? { shot: fallback, carry: null, accepted: fallback } : null;
}

function pick(
  candidates: Candidate[],
  build: PickFor,
  main: Map<string, BaselineSnapshot>,
  moved: (prior: Candidate, main: BaselineSnapshot) => boolean,
): Map<string, Baseline> {
  const accepted = pickAccepted(candidates);
  const previous = new Map<string, Candidate>();
  for (const row of candidates) {
    const key = snapshotKeyOf(row);
    if (row.branch === build.branch && !previous.has(key)) previous.set(key, row);
  }
  const behind = imageBehind(candidates, build.branch);
  const one = (key: string): Baseline | null => {
    const prior = previous.get(key);
    const onMain = main.get(key);
    const own = behind(prior);
    // Main's shot once main has moved under the branch, or when the branch only repeated main's.
    if (prior && onMain && (own?.branch !== build.branch || moved(prior, onMain)))
      return { shot: onMain, carry: null, accepted: onMain };
    const held = behind(accepted.get(key));
    return pickOne(own, held?.branch === build.branch ? baselineOf(held) : onMain);
  };
  const picked = new Map<string, Baseline>();
  for (const key of new Set([...accepted.keys(), ...previous.keys()])) {
    const baseline = one(key);
    if (baseline) picked.set(key, baseline);
  }
  return picked;
}

/**
 * Whether main's shot for a key has moved on since the branch's previous shot was measured against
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
): Promise<(prior: Candidate, main: BaselineSnapshot) => boolean> {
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

/**
 * What one shot is compared against: the pick, unless that was rendered in another environment and
 * main's accepted shot was rendered in the shot's own (PS-282). A branch whose previous build came
 * from an old environment is then measured once main is captured in the new one, rather than
 * asking for a re-baseline, and having no verdict, on every build after. An undecided change in
 * the old environment cannot be carried by a shot from the new one, so main's shot is measured
 * against plainly: a change still there is shown again.
 */
export function baselineFor(
  baselines: Baselines,
  shot: SnapshotKey & { envFingerprint: string },
): Baseline | undefined {
  const key = snapshotKeyOf(shot);
  const picked = baselines.byKey.get(key);
  if (!picked || picked.shot.envFingerprint === shot.envFingerprint) return picked;
  const main = baselines.main.get(key);
  if (main?.envFingerprint !== shot.envFingerprint) return picked;
  return { shot: main, carry: null, accepted: main };
}

/**
 * `decidedBy`: only builds decided by then (`decided_at`) are candidates. A `ci` project passes
 * its build's `createdAt`, so the pick `POST /baselines` gave the CLI is the one finalise makes,
 * even when a build it could pick reaches its verdict during the upload.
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
  const main = pickMain(candidates, build);
  return {
    byKey: pick(candidates, build, main, await mainMovedTest(db, candidates, build)),
    removed: await removedSince(db, baselineBuildId, keys),
    main,
  };
}
