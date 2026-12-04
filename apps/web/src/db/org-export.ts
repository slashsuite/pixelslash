import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { inChunks } from "./chunks";
import { type Db, NotFoundError } from "./db";
import type { FlakeEvidence } from "./diff-json";
import type { IgnoreBox } from "./ignore-boxes";
import { requireOwner } from "./members";
import { type ConfigExport, exportOverrides } from "./override-export";
import {
  ORG_EXPORT_VERSION,
  type ExportBuild,
  type ExportFlake,
  type ExportFlakeEvidence,
  type ExportPerson,
  type ExportShot,
  type OrgExport,
  type ShotIdentity,
} from "./org-export-types";
import { type Override, variantOf } from "./overrides";
import { builds, flakes, orgs, projects, snapshots, users } from "./schema";
import { diffOverrides, ignoreBoxes } from "./schema-overrides";
import { unchangedShots } from "./schema-unchanged-shots";

/**
 * An owner's export of their org as JSON: its projects with their review-UI config (overrides and
 * ignore boxes, as `pixelslash.config.json` routes), flaky shots, builds and every shot's review
 * decision. Records only: no image bytes, no blob keys, no signed URLs, no tokens and no model key,
 * so the file says what was decided and by whom, not what the pages looked like.
 *
 * Every table is read in bulk across the org's projects, builds and people (`inChunks`), so the
 * statement count grows with the org's size in chunks of ids, never once per project or build.
 * Shots are read from `snapshots` and `unchanged_shots` apart, not through the `build_shots` view.
 */

const iso = (d: Date | null): string | null => d && d.toISOString();

const byKey = <T extends ShotIdentity>(a: T, b: T) =>
  a.name.localeCompare(b.name) ||
  a.platform.localeCompare(b.platform) ||
  a.browser.localeCompare(b.browser) ||
  a.viewport.localeCompare(b.viewport) ||
  a.theme.localeCompare(b.theme);

/** Group `rows` by `key`, keeping each group in the rows' order. */
function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const list = out.get(k);
    if (list) list.push(row);
    else out.set(k, [row]);
  }
  return out;
}

const evidenceOf = ({ imageKey: _key, captures, ...rest }: FlakeEvidence): ExportFlakeEvidence => ({
  ...rest,
  captures: captures.map(({ run }) => ({ run })),
});

/** The projects' config, flakes and builds, each table in one read per chunk of projects. */
async function readProjects(db: Db, projectIds: string[]) {
  const inProjects = <R>(read: (part: string[]) => Promise<R[]>) => inChunks(projectIds, 0, read);
  const overrideRows = await inProjects((part) =>
    db.select().from(diffOverrides).where(inArray(diffOverrides.projectId, part)),
  );
  const boxRows = await inProjects((part) =>
    db
      .select()
      .from(ignoreBoxes)
      .where(and(inArray(ignoreBoxes.projectId, part), isNull(ignoreBoxes.clearedAt))),
  );
  const flakeRows = await inProjects((part) =>
    db.select().from(flakes).where(inArray(flakes.projectId, part)),
  );
  const buildRows = await inProjects((part) =>
    db
      .select({
        id: builds.id,
        projectId: builds.projectId,
        branch: builds.branch,
        commitSha: builds.commitSha,
        status: builds.status,
        createdAt: builds.createdAt,
        finishedAt: builds.finishedAt,
        decidedAt: builds.decidedAt,
      })
      .from(builds)
      .where(inArray(builds.projectId, part))
      .orderBy(asc(builds.createdAt), asc(builds.id)),
  );
  return { overrideRows, boxRows, flakeRows, buildRows };
}

const SHOT_KEY = {
  name: snapshots.name,
  platform: snapshots.platform,
  browser: snapshots.browser,
  viewport: snapshots.viewport,
  theme: snapshots.theme,
};

/** The builds' shots: their rows and their unchanged entries, each in one read per chunk of builds. */
async function readShots(db: Db, buildIds: string[]) {
  const shotRows = await inChunks(buildIds, 0, (part) =>
    db
      .select({
        id: snapshots.id,
        buildId: snapshots.buildId,
        ...SHOT_KEY,
        diffStatus: snapshots.diffStatus,
        baselineSnapshotId: snapshots.baselineSnapshotId,
        reviewState: snapshots.reviewState,
        reviewedBy: snapshots.reviewedBy,
        reviewedAt: snapshots.reviewedAt,
      })
      .from(snapshots)
      .where(inArray(snapshots.buildId, part)),
  );
  const unchangedRows = await inChunks(buildIds, 0, (part) =>
    db
      .select({
        buildId: unchangedShots.buildId,
        name: unchangedShots.name,
        platform: unchangedShots.platform,
        browser: unchangedShots.browser,
        viewport: unchangedShots.viewport,
        theme: unchangedShots.theme,
        baselineSnapshotId: unchangedShots.baselineSnapshotId,
        reviewState: unchangedShots.reviewState,
        reviewedBy: unchangedShots.reviewedBy,
        reviewedAt: unchangedShots.reviewedAt,
      })
      .from(unchangedShots)
      .where(inArray(unchangedShots.buildId, part)),
  );
  return { shotRows, unchangedRows };
}

/** Each user the export names, read once, by id; one who no longer exists keeps only the id. */
async function readPeople(db: Db, ids: (string | null)[]) {
  const known = ids.filter((id): id is string => id !== null);
  const rows = await inChunks(known, 0, (part) =>
    db
      .select({ id: users.id, login: users.login, name: users.name })
      .from(users)
      .where(inArray(users.id, part)),
  );
  const people = new Map(rows.map((u) => [u.id, u]));
  const person = (id: string | null): ExportPerson | null => {
    if (id === null) return null;
    const u = people.get(id);
    return { id, login: u?.login ?? null, name: u?.name ?? null };
  };
  return { person, login: (id: string) => people.get(id)?.login ?? id };
}

type People = Awaited<ReturnType<typeof readPeople>>;
type Read = Awaited<ReturnType<typeof readProjects>>;

/** The project's review-UI config, as `pixelslash.config.json` routes: overrides and live boxes. */
function configOf(read: Read, { login }: People) {
  const overridesOf = groupBy(read.overrideRows, (o) => o.projectId);
  const boxesOf = groupBy(read.boxRows, (b) => b.projectId);
  return (projectId: string): ConfigExport => {
    const overrides: Override[] = (overridesOf.get(projectId) ?? [])
      .map((o) => ({
        name: o.name,
        variant: variantOf(o),
        options: o.options,
        by: login(o.updatedBy),
        at: o.updatedAt,
      }))
      .toSorted((a, b) => a.name.localeCompare(b.name));
    const boxes: IgnoreBox[] = (boxesOf.get(projectId) ?? []).map((b) => ({
      id: b.id,
      name: b.name,
      variant: variantOf(b),
      rect: { x: b.x, y: b.y, width: b.width, height: b.height },
      by: login(b.createdBy),
      at: b.createdAt,
      cleared: null,
    }));
    return exportOverrides(overrides, boxes);
  };
}

function flakeOf({ person }: People) {
  return (f: Read["flakeRows"][number]): ExportFlake => ({
    id: f.id,
    name: f.name,
    platform: f.platform,
    browser: f.browser,
    viewport: f.viewport,
    theme: f.theme,
    status: f.status,
    note: f.note,
    resolutionNote: f.resolutionNote,
    createdBy: person(f.createdBy),
    resolvedBy: person(f.resolvedBy),
    createdAt: f.createdAt.toISOString(),
    resolvedAt: iso(f.resolvedAt),
    evidence: f.evidence.map(evidenceOf),
  });
}

/** A build with its shots: the rows, and each unchanged entry named as `build_shots` names it. */
function buildOf(shots: Awaited<ReturnType<typeof readShots>>, { person }: People) {
  const shotsOf = groupBy<ExportShot & { buildId: string }>(
    [
      ...shots.shotRows.map(({ reviewedBy, reviewedAt, ...row }) => ({
        ...row,
        reviewedAt: iso(reviewedAt),
        reviewer: person(reviewedBy),
      })),
      ...shots.unchangedRows.map(({ reviewedBy, reviewedAt, ...row }) => ({
        ...row,
        id: `${row.buildId}~${row.baselineSnapshotId}`,
        diffStatus: "unchanged" as const,
        reviewedAt: iso(reviewedAt),
        reviewer: person(reviewedBy),
      })),
    ],
    (s) => s.buildId,
  );
  return ({ projectId: _project, ...b }: Read["buildRows"][number]): ExportBuild => ({
    ...b,
    createdAt: b.createdAt.toISOString(),
    finishedAt: iso(b.finishedAt),
    decidedAt: iso(b.decidedAt),
    shots: (shotsOf.get(b.id) ?? []).toSorted(byKey).map(({ buildId: _build, ...shot }) => shot),
  });
}

/**
 * The org as an owner exports it. A member who is not an owner is refused (`ForbiddenError`); a
 * non-member, or a deleted org, reads as not found.
 */
export async function exportOrg(
  db: Db,
  userId: string,
  orgId: string,
  now: Date = new Date(),
): Promise<OrgExport> {
  await requireOwner(db, userId, orgId);
  const [org] = await db
    .select({ id: orgs.id, name: orgs.name })
    .from(orgs)
    .where(eq(orgs.id, orgId));
  if (!org) throw new NotFoundError("org");
  const projectRows = await db
    .select({
      id: projects.id,
      name: projects.name,
      githubRepo: projects.githubRepo,
      defaultBranch: projects.defaultBranch,
      createdAt: projects.createdAt,
    })
    .from(projects)
    .where(eq(projects.orgId, orgId))
    .orderBy(asc(projects.name), asc(projects.id));
  const read = await readProjects(
    db,
    projectRows.map((p) => p.id),
  );
  const shots = await readShots(
    db,
    read.buildRows.map((b) => b.id),
  );
  const people = await readPeople(db, [
    ...read.overrideRows.map((r) => r.updatedBy),
    ...read.boxRows.map((r) => r.createdBy),
    ...read.flakeRows.flatMap((r) => [r.createdBy, r.resolvedBy]),
    ...shots.shotRows.map((r) => r.reviewedBy),
    ...shots.unchangedRows.map((r) => r.reviewedBy),
  ]);
  const config = configOf(read, people);
  const buildsOf = groupBy(read.buildRows, (b) => b.projectId);
  const flakesOf = groupBy(read.flakeRows, (f) => f.projectId);
  return {
    version: ORG_EXPORT_VERSION,
    exportedAt: now.toISOString(),
    org,
    projects: projectRows.map((p) => ({
      id: p.id,
      name: p.name,
      githubRepo: p.githubRepo,
      defaultBranch: p.defaultBranch,
      createdAt: p.createdAt.toISOString(),
      config: config(p.id),
      flakes: (flakesOf.get(p.id) ?? []).toSorted(byKey).map(flakeOf(people)),
      builds: (buildsOf.get(p.id) ?? []).map(buildOf(shots, people)),
    })),
  };
}
