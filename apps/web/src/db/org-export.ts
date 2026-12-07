import { asc, eq } from "drizzle-orm";
import { type Db, NotFoundError } from "./db";
import type { FlakeEvidence } from "./diff-json";
import type { IgnoreBox } from "./ignore-boxes";
import { requireOwner } from "./members";
import { type ConfigExport, exportOverrides } from "./override-export";
import {
  type People,
  type PlannedBuild,
  type Settings,
  groupBuilds,
  peopleReader,
  planBuilds,
  readBuilds,
  readSettings,
  readShots,
} from "./org-export-read";
import {
  ORG_EXPORT_VERSION,
  type ExportBuild,
  type ExportFlake,
  type ExportFlakeEvidence,
  type ExportShot,
  type OrgExport,
  type ShotIdentity,
} from "./org-export-types";
import { type Override, variantOf } from "./overrides";
import { orgs, projects } from "./schema";

/**
 * An owner's export of their org as JSON: its projects with their review-UI config (overrides and
 * ignore boxes, as `pixelslash.config.json` routes), flaky shots, builds and every shot's review
 * decision. Records only: no image bytes, no blob keys, no signed URLs, no tokens and no model key,
 * so the file says what was decided and by whom, not what the pages looked like.
 *
 * It is written as it is read: a group of builds and their shots at a time (`groupBuilds`), so an
 * org of any size exports without its shots ever being held together.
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

/** The evidence fields an export holds, each by name: a field added to the evidence stays out. */
const evidenceOf = (e: FlakeEvidence): ExportFlakeEvidence => ({
  buildId: e.buildId,
  snapshotId: e.snapshotId,
  captures: e.captures.map(({ run }) => ({ run })),
  runs: e.runs,
  differed: e.differed,
  regions: e.regions,
  engineVersion: e.engineVersion,
  policy: e.policy,
  at: e.at,
});

/** The project's review-UI config, as `pixelslash.config.json` routes: overrides and live boxes. */
function configOf(read: Settings, { login }: People) {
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
  return (f: Settings["flakeRows"][number]): ExportFlake => ({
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

type BuildRow = NonNullable<ReturnType<Awaited<ReturnType<typeof readBuilds>>["get"]>>;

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
  return (b: BuildRow): ExportBuild => ({
    ...b,
    createdAt: b.createdAt.toISOString(),
    finishedAt: iso(b.finishedAt),
    decidedAt: iso(b.decidedAt),
    shots: (shotsOf.get(b.id) ?? []).toSorted(byKey).map(({ buildId: _build, ...shot }) => shot),
  });
}

/** `object` as JSON left open at the end, inside a last property `list` that is an array. */
const openList = (object: object, list: string) =>
  `${JSON.stringify(object).slice(0, -1)},"${list}":[`;

type ProjectHead = Omit<OrgExport["projects"][number], "builds">;

/** The org's projects and their settings: all of the export but its builds. */
async function readHeads(db: Db, orgId: string, people: People): Promise<ProjectHead[]> {
  const rows = await db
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
  const settings = await readSettings(
    db,
    rows.map((p) => p.id),
  );
  await people.load([
    ...settings.overrideRows.map((r) => r.updatedBy),
    ...settings.boxRows.map((r) => r.createdBy),
    ...settings.flakeRows.flatMap((r) => [r.createdBy, r.resolvedBy]),
  ]);
  const config = configOf(settings, people);
  const flakesOf = groupBy(settings.flakeRows, (f) => f.projectId);
  return rows.map((p) => ({
    id: p.id,
    name: p.name,
    githubRepo: p.githubRepo,
    defaultBranch: p.defaultBranch,
    createdAt: p.createdAt.toISOString(),
    config: config(p.id),
    flakes: (flakesOf.get(p.id) ?? []).toSorted(byKey).map(flakeOf(people)),
  }));
}

/** A build to write, and the text that goes before it: the end of the last project and its own start. */
type Step = PlannedBuild & { opens: string };

/** The builds in the file's order, each with the project text before it, and what ends the file. */
function layOut(start: string, heads: ProjectHead[], planned: PlannedBuild[]) {
  const buildsOf = groupBy(planned, (b) => b.projectId);
  const steps: Step[] = [];
  let text = start;
  heads.forEach((head, i) => {
    text += `${i > 0 ? "," : ""}${openList(head, "builds")}`;
    for (const build of buildsOf.get(head.id) ?? []) {
      steps.push({ ...build, opens: text });
      text = "";
    }
    text += "]}";
  });
  return { steps, end: `${text}]}` };
}

/** Reads one group of builds and returns its text. A build deleted since the plan is left out. */
function groupWriter(db: Db, people: People) {
  let separator = "";
  return async (group: Step[]): Promise<string> => {
    const ids = group.map((b) => b.id);
    const rows = await readBuilds(db, ids);
    const shots = await readShots(db, ids);
    await people.load([...shots.shotRows, ...shots.unchangedRows].map((r) => r.reviewedBy));
    const toBuild = buildOf(shots, people);
    let text = "";
    for (const { id, opens } of group) {
      if (opens) separator = "";
      text += opens;
      const row = rows.get(id);
      if (!row) continue;
      text += separator + JSON.stringify(toBuild(row));
      separator = ",";
    }
    return text;
  };
}

async function* writeParts(db: Db, people: People, { steps, end }: ReturnType<typeof layOut>) {
  const write = groupWriter(db, people);
  for (const group of groupBuilds(steps)) yield write(group);
  yield end;
}

/** An export that may start: its org, and the JSON text of an `OrgExport`, read as it is taken. */
export type OrgExportText = {
  org: OrgExport["org"];
  parts: AsyncGenerator<string, void, undefined>;
};

/**
 * The org as an owner exports it. A member who is not an owner is refused (`ForbiddenError`); a
 * non-member, or a deleted org, reads as not found. Both are settled before this resolves; only the
 * builds and their shots are read later, as `parts` is.
 */
export async function exportOrg(
  db: Db,
  userId: string,
  orgId: string,
  now: Date = new Date(),
): Promise<OrgExportText> {
  await requireOwner(db, userId, orgId);
  const [org] = await db
    .select({ id: orgs.id, name: orgs.name })
    .from(orgs)
    .where(eq(orgs.id, orgId));
  if (!org) throw new NotFoundError("org");
  const people = peopleReader(db);
  const heads = await readHeads(db, orgId, people);
  const planned = await planBuilds(
    db,
    heads.map((p) => p.id),
  );
  const start = openList(
    { version: ORG_EXPORT_VERSION, exportedAt: now.toISOString(), org },
    "projects",
  );
  return { org, parts: writeParts(db, people, layOut(start, heads, planned)) };
}
