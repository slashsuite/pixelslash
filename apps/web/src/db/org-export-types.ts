import type { FlakeEvidence } from "./diff-json";
import type { ConfigExport } from "./override-export";
import type { BuildStatus, DiffStatus, FlakeStatus, ReviewState } from "./schema";

/* The shape of an org export (`org-export.ts`): what the file holds, and nothing it leaves out. */

/** Bumped when the shape of the file changes. */
export const ORG_EXPORT_VERSION = 1;

/** Who did something: their id, and their login and name while the user still exists. */
export type ExportPerson = { id: string; login: string | null; name: string | null };

export type ShotIdentity = {
  name: string;
  platform: string;
  browser: string;
  viewport: string;
  theme: string;
};

export type ExportShot = ShotIdentity & {
  /** A row's id; an unchanged entry's is `<build id>~<baseline id>`, as `build_shots` names it. */
  id: string;
  /** Null until the shot is diffed; `unchanged` for a shot held as the same as its baseline. */
  diffStatus: DiffStatus | null;
  baselineSnapshotId: string | null;
  reviewState: ReviewState;
  reviewedAt: string | null;
  reviewer: ExportPerson | null;
};

export type ExportBuild = {
  id: string;
  branch: string;
  commitSha: string;
  status: BuildStatus;
  createdAt: string;
  finishedAt: string | null;
  decidedAt: string | null;
  shots: ExportShot[];
};

/** The part of a flake's evidence an export holds: which runs differed and where, never a blob key. */
export type ExportFlakeEvidence = Pick<
  FlakeEvidence,
  "buildId" | "snapshotId" | "runs" | "differed" | "regions" | "engineVersion" | "policy" | "at"
> & { captures: { run: number }[] };

export type ExportFlake = ShotIdentity & {
  id: string;
  status: FlakeStatus;
  note: string | null;
  resolutionNote: string | null;
  createdBy: ExportPerson | null;
  resolvedBy: ExportPerson | null;
  createdAt: string;
  resolvedAt: string | null;
  evidence: ExportFlakeEvidence[];
};

type ExportProject = {
  id: string;
  name: string;
  githubRepo: string | null;
  defaultBranch: string;
  createdAt: string;
  config: ConfigExport;
  flakes: ExportFlake[];
  builds: ExportBuild[];
};

export type OrgExport = {
  version: typeof ORG_EXPORT_VERSION;
  exportedAt: string;
  org: { id: string; name: string };
  projects: ExportProject[];
};
