import {
  Button,
  Callout,
  Caption,
  Cluster,
  IconButton,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
  TextLink,
  Text,
} from "@slashsuite/ui-react";
import { MixBar, ToReview, stripeToneOf } from "#/components/build-mix";
import { StatusBadge } from "#/components/ui";
import type { LatestBuild, OrgOverview, ProjectOverview } from "#/db/orgs";
import { formatNumber, formatRelative } from "#/lib/format";
import { hrefTo } from "#/lib/href";

/** The words for a number: `1 invite`, `2 invites`. */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${formatNumber(count)} ${count === 1 ? one : many}`;
}

/** Which build is latest (verdict, branch, commit, PR), or how to get a first one. */
function BuildCell({ project }: { project: ProjectOverview }) {
  const { latest } = project;
  if (!latest) {
    return (
      <Stack gap="xs">
        <Text tone="muted">no builds</Text>
        <TextLink
          size="sm"
          href={hrefTo("/projects/$projectId/settings", { projectId: project.id })}
        >
          Set up uploads →
        </TextLink>
      </Stack>
    );
  }
  // The verdict and commit on one line, the branch on its own below: a long branch name gets the
  // column's whole width instead of what a pill and a sha leave of it.
  return (
    <Stack gap="xs">
      <Cluster gap="sm">
        <StatusBadge status={latest.status} />
        <Caption as="span" mono>
          {latest.commitSha.slice(0, 7)}
        </Caption>
        {latest.prNumber !== null && <Caption as="span">PR #{latest.prNumber}</Caption>}
      </Cluster>
      <Text as="span" lines={1} title={latest.branch}>
        {latest.branch}
      </Text>
    </Stack>
  );
}

/** When the latest build landed, or when the project was made if it has none. */
function Updated({ project, now }: { project: ProjectOverview; now: Date }) {
  const { latest } = project;
  return (
    <span data-testid="rel-time" title={(latest?.createdAt ?? project.createdAt).toISOString()}>
      {latest
        ? formatRelative(latest.createdAt, now)
        : `created ${formatRelative(project.createdAt, now)}`}
    </span>
  );
}

function ProjectRow({ project, now }: { project: ProjectOverview; now: Date }) {
  const { latest } = project;
  const shots = latest ? latest.total - latest.counts.removed : 0;
  return (
    <TableRow
      data-testid={project.parentName === null ? "project-row" : "subproject-row"}
      stripe={stripeToneOf(latest)}
    >
      <TableCell
        indent={project.parentName === null ? undefined : 1}
        secondary={latest ? plural(shots, "shot") : "no builds yet"}
      >
        <TextLink stretch href={hrefTo("/projects/$projectId", { projectId: project.id })}>
          {project.name}
        </TextLink>
      </TableCell>
      <TableCell>
        <BuildCell project={project} />
      </TableCell>
      <TableCell>
        {latest ? (
          <MixBar counts={latest.counts} />
        ) : (
          <Text as="span" tone="muted">
            n/a
          </Text>
        )}
      </TableCell>
      <TableCell>
        <ToReview build={latest} defaultBranch={project.defaultBranch} />
      </TableCell>
      <TableCell tone="muted">
        <Updated project={project} now={now} />
      </TableCell>
      <TableCell align="end">
        <IconButton
          icon="settings"
          variant="ghost"
          label={`${project.name} settings`}
          href={hrefTo("/projects/$projectId/settings", { projectId: project.id })}
        />
      </TableCell>
    </TableRow>
  );
}

/** A project's name, and a subproject's as `Project / Subproject`. */
const labelOf = (project: ProjectOverview) =>
  project.parentName === null ? project.name : `${project.parentName} / ${project.name}`;

/** One link per build that is waiting on someone, and the next one to open. */
export function WaitingStrip({ org }: { org: OrgOverview }) {
  const waiting = org.projects.filter(
    (project): project is ProjectOverview & { latest: LatestBuild } =>
      project.latest !== null && project.latest.counts.toReview > 0,
  );
  const [next] = waiting;
  if (!next) return null;
  return (
    <Callout
      data-testid="waiting-strip"
      tone="warn"
      actions={
        <Button
          variant="outline"
          size="sm"
          icon="chevron-right"
          href={hrefTo("/projects/$projectId/builds/$buildId", {
            projectId: next.id,
            buildId: next.latest.id,
          })}
        >
          Review next
        </Button>
      }
    >
      <Cluster gap="sm">
        {waiting.map((project, index) => (
          <Cluster key={project.id} gap="sm">
            {index > 0 && (
              <Text as="span" tone="muted">
                ·
              </Text>
            )}
            <TextLink
              href={hrefTo("/projects/$projectId/builds/$buildId", {
                projectId: project.id,
                buildId: project.latest.id,
              })}
            >
              {labelOf(project)} · {project.latest.branch}
            </TextLink>
            <Text as="span" tone="muted">
              {project.latest.counts.toReview} to review
            </Text>
          </Cluster>
        ))}
      </Cluster>
    </Callout>
  );
}

export function ProjectTable({ org, now }: { org: OrgOverview; now: Date }) {
  return (
    <Table label="Projects" narrow="stack">
      <TableHead>
        <TableRow>
          <TableHeaderCell>Project</TableHeaderCell>
          <TableHeaderCell>Latest build</TableHeaderCell>
          <TableHeaderCell>Snapshots</TableHeaderCell>
          <TableHeaderCell>To review</TableHeaderCell>
          <TableHeaderCell>Updated</TableHeaderCell>
          <TableHeaderCell align="end" label="Settings" />
        </TableRow>
      </TableHead>
      <TableBody>
        {org.projects.map((project) => (
          <ProjectRow key={project.id} project={project} now={now} />
        ))}
      </TableBody>
    </Table>
  );
}
