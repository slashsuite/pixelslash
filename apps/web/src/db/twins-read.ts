import { and, desc, eq, inArray, isNotNull, ne, notInArray, or } from "drizzle-orm";
import { type Platform, type Twin, platformOfServer } from "#/lib/twins";
import { inChunks } from "./chunks";
import type { Db } from "./db";
import { heldShot, notSkippedFlaky } from "./markers";
import { builds } from "./schema";
import { buildShots } from "./schema-unchanged-shots";
import { amongBuilds } from "./unchanged-shots";

// The reads under the twin pairing (PS-295, `db/twins.ts`): which shots a build holds, which are
// the current baselines on a platform, and which build of a project sits at a commit.

/** Builds that hold diffed shots: the ones a twin may be read from. */
const DIFFED = ["changes", "passed", "failed"] as const;

type Shot = Omit<Twin, "source">;

export type Held = Shot & { name: string; theme: string };

/**
 * Parameters `baselineWhere` binds that do not depend on its inputs: the status list (2), the
 * accepted and passed groups (2 and 1), the removed marker (1) and the skipped flaky shot (2).
 */
const FIXED_PARAMS = 8;

/** The android and ios values of the stored column, and the web side excluding them. */
const NATIVE_VALUES = ["android", "ios"];

/** Split `platforms` into the native values bound by `IN` and whether web (`NOT IN` both natives) is asked. */
function platformSides(platforms: readonly Platform[]) {
  return { natives: platforms.filter((p) => p !== "web"), web: platforms.includes("web") };
}

/** `platform` of the stored column, in SQL: android and ios are themselves, anything else is web. */
function onPlatforms(platforms: readonly Platform[]) {
  const { natives, web } = platformSides(platforms);
  return or(
    natives.length > 0 ? inArray(buildShots.platform, natives) : undefined,
    web ? notInArray(buildShots.platform, NATIVE_VALUES) : undefined,
  );
}

/** The parameters the baselines read binds besides the names, counted from its inputs. */
function otherParams(
  projectIds: readonly string[],
  platforms: readonly Platform[],
  exceptBuild: string | undefined,
): number {
  const { natives, web } = platformSides(platforms);
  return (
    FIXED_PARAMS +
    projectIds.length +
    (exceptBuild === undefined ? 0 : 1) +
    natives.length +
    (web ? NATIVE_VALUES.length : 0)
  );
}

const columns = {
  id: buildShots.id,
  name: buildShots.name,
  theme: buildShots.theme,
  stored: buildShots.platform,
  browser: buildShots.browser,
  viewport: buildShots.viewport,
  metricsKey: buildShots.metricsKey,
  buildId: buildShots.buildId,
  projectId: builds.projectId,
  commitSha: builds.commitSha,
  createdAt: builds.createdAt,
};

export type Raw = {
  id: string;
  name: string;
  theme: string;
  stored: string;
  browser: string;
  viewport: string;
  metricsKey: string | null;
  buildId: string;
  projectId: string;
};

export function held(raw: Raw, projectName: (id: string) => string): Held {
  const platform = platformOfServer(raw.stored);
  return {
    snapshotId: raw.id,
    name: raw.name,
    theme: raw.theme,
    platform,
    device: platform === "web" ? null : raw.browser,
    viewport: raw.viewport,
    projectId: raw.projectId,
    projectName: projectName(raw.projectId),
    buildId: raw.buildId,
    hasMetrics: raw.metricsKey !== null,
    stale: null,
  };
}

/** The shots one build holds (its removed markers are not shots). */
export async function shotsOf(db: Db, buildId: string): Promise<Raw[]> {
  return db
    .select(columns)
    .from(buildShots)
    .innerJoin(builds, eq(builds.id, buildShots.buildId))
    .where(and(eq(buildShots.buildId, buildId), heldShot(buildShots)));
}

/** What makes a shot a current baseline, as in `db/baselines.ts`: a removed marker or a skipped flaky shot never is. */
function baselineWhere(
  projectIds: string[],
  platforms: readonly Platform[],
  exceptBuild: string | undefined,
) {
  return and(
    amongBuilds(
      and(
        inArray(builds.projectId, projectIds),
        exceptBuild === undefined ? undefined : ne(builds.id, exceptBuild),
        inArray(builds.status, ["changes", "passed"]),
      ),
    ),
    // Accepted: the build passed, or a reviewer accepted the shot; and measured, or accepted as it is.
    or(eq(builds.status, "passed"), eq(buildShots.reviewState, "accepted")),
    or(isNotNull(buildShots.diffStatus), eq(buildShots.reviewState, "accepted")),
    heldShot(buildShots),
    notSkippedFlaky(buildShots),
    onPlatforms(platforms),
  );
}

/**
 * The newest accepted shot per shot key, in the given projects, on the given platforms and
 * under the given names (every name when `names` is left out; the release check, PS-297, reads
 * them all): what a project's baselines are right now.
 */
export async function baselinesOf(
  db: Db,
  input: {
    projectIds: string[];
    platforms: Platform[];
    names?: string[];
    exceptBuild?: string;
  },
): Promise<Raw[]> {
  if (input.platforms.length === 0) return [];
  const read = (names: string[] | undefined) =>
    db
      .select(columns)
      .from(buildShots)
      .innerJoin(builds, eq(builds.id, buildShots.buildId))
      .where(
        and(
          baselineWhere(input.projectIds, input.platforms, input.exceptBuild),
          names === undefined ? undefined : inArray(buildShots.name, names),
        ),
      )
      .orderBy(desc(builds.createdAt), desc(buildShots.id));
  const rows =
    input.names === undefined
      ? await read(undefined)
      : await inChunks(
          input.names,
          otherParams(input.projectIds, input.platforms, input.exceptBuild),
          read,
        );
  const newest = new Map<string, Raw>();
  for (const row of rows.toSorted(
    (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id),
  )) {
    const key = JSON.stringify([
      row.projectId,
      row.name,
      platformOfServer(row.stored),
      row.browser,
      row.viewport,
      row.theme,
    ]);
    if (!newest.has(key)) newest.set(key, row);
  }
  return [...newest.values()];
}

/**
 * Whether the projects hold any current baseline on the platform, under any name. A platform that
 * has baselines is in play even when none shares a name with this build: its shots then have no twin.
 */
export async function hasBaselines(
  db: Db,
  input: { projectIds: string[]; platform: Platform; exceptBuild: string },
): Promise<boolean> {
  const [row] = await db
    .select({ id: buildShots.id })
    .from(buildShots)
    .innerJoin(builds, eq(builds.id, buildShots.buildId))
    .where(baselineWhere(input.projectIds, [input.platform], input.exceptBuild))
    .limit(1);
  return row !== undefined;
}

/** The twin project's newest diffed build at `commitSha`, or null. */
export async function buildAtCommit(db: Db, projectId: string, commitSha: string) {
  const [row] = await db
    .select({ id: builds.id, commitSha: builds.commitSha })
    .from(builds)
    .where(
      and(
        eq(builds.projectId, projectId),
        eq(builds.commitSha, commitSha),
        inArray(builds.status, [...DIFFED]),
      ),
    )
    .orderBy(desc(builds.createdAt), desc(builds.id))
    .limit(1);
  return row ?? null;
}
