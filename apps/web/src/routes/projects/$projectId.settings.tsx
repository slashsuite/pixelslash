import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import {
  Breadcrumbs,
  Button,
  ButtonGroup,
  Callout,
  Card,
  CopyLine,
  ListLayout,
  Pill,
  Radio,
  RadioGroup,
  SectionHeading,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
  Text,
} from "@slashsuite/ui-react";
import { orgCrumb, projectCrumbs } from "#/components/crumbs";
import { IgnoreBoxSettings } from "#/components/ignore-box-settings";
import { ModelSettings } from "#/components/model-settings";
import { OverrideSettings } from "#/components/override-trail";
import { TwinSettings } from "#/components/twin-settings";
import { DefaultBranch, GithubRepo, UploadCommand } from "#/components/project-cards";
import { AddSubproject, InheritedSettings } from "#/components/subprojects";
import { InlineForm, Page, useHydrated } from "#/components/ui";
import { formatDateTime } from "#/lib/format";
import type { DiffLocation } from "#/db/schema";
import { getProjectSettings, issueToken, revokeToken, saveDiffLocation } from "#/server/fns";
import { getTwinOptions } from "#/server/twin-fns";
import { titled } from "#/lib/page-title";

export const Route = createFileRoute("/projects/$projectId/settings")({
  loader: async ({ params }) => {
    const data = { projectId: params.projectId };
    const [settings, twinOptions] = await Promise.all([
      getProjectSettings({ data }),
      getTwinOptions({ data }),
    ]);
    return { ...settings, twinOptions };
  },
  head: ({ loaderData }) => titled("Settings", loaderData?.project.name),
  component: ProjectSettings,
});

function ProjectSettings() {
  const { project, org, tokens, overrides, model, checks, twinOptions, serverUrl } =
    Route.useLoaderData();
  const hydrated = useHydrated();
  return (
    <Page>
      <ListLayout
        breadcrumbs={<Breadcrumbs items={[orgCrumb(org), ...projectCrumbs(project), "Settings"]} />}
        title={`${project.name} · settings`}
      >
        {project.parent && <InheritedSettings parent={project.parent} />}
        {!project.parent && <TokensCard projectId={project.id} tokens={tokens} />}
        {!project.parent && <DefaultBranch projectId={project.id} branch={project.defaultBranch} />}
        <DiffLocationForm projectId={project.id} saved={project.diffLocation} hydrated={hydrated} />
        <TwinSettings
          projectId={project.id}
          saved={project.twinProjectId}
          options={twinOptions}
          hydrated={hydrated}
        />
        {!project.parent && (
          <GithubRepo
            projectId={project.id}
            repo={project.githubRepo}
            comment={project.githubComment}
            configured={checks}
          />
        )}
        <OverrideSettings projectId={project.id} overrides={overrides} hydrated={hydrated} />
        <IgnoreBoxSettings
          projectId={project.id}
          boxes={overrides.boxes}
          trail={overrides.boxTrail}
          hydrated={hydrated}
        />
        {!project.parent && (
          <ModelSettings
            scope={{ kind: "project", projectId: project.id }}
            saved={model.source === "project" ? model.model : null}
            source={model}
            orgSettingsHref={`/orgs?org=${org.id}&tab=model`}
            hydrated={hydrated}
          />
        )}
        {!project.parent && <AddSubproject projectId={project.id} />}
        <UploadCommand
          serverUrl={serverUrl}
          subproject={project.parent ? project.name : undefined}
        />
      </ListLayout>
    </Page>
  );
}

/** The project's CI tokens: issue one (shown once) and the list. A subproject has none of its own. */
function TokensCard({ projectId, tokens }: { projectId: string; tokens: Token[] }) {
  const router = useRouter();
  const hydrated = useHydrated();
  const [issued, setIssued] = useState<string | null>(null);
  const issue = async (name: string) => {
    const { token } = await issueToken({ data: { projectId, name } });
    setIssued(token);
    await router.invalidate();
  };
  return (
    <Card>
      <Stack gap="md">
        <Stack gap="xs">
          <SectionHeading>CI tokens</SectionHeading>
          <Text>
            CI uploads builds with a token. It is shown once, when issued; store it as a CI secret.
          </Text>
        </Stack>
        {issued && (
          <Callout tone="warn" title="Copy this token now. It will not be shown again.">
            <CopyLine label="token" text={issued} data-testid="issued-token" />
          </Callout>
        )}
        <InlineForm
          label="Token name, e.g. github-actions"
          button="Issue token"
          busyLabel="Issuing…"
          emptyReason="Name the token first: where it will be used."
          onSubmit={issue}
        />
        <TokenTable tokens={tokens} hydrated={hydrated} />
      </Stack>
    </Card>
  );
}

const LOCATIONS: { value: DiffLocation; label: string; detail: string }[] = [
  {
    value: "ci",
    label: "In CI",
    detail:
      "The CLI diffs each shot against the baseline the server picks and uploads the result; the server checks it and stores it.",
  },
  {
    value: "server",
    label: "On the server",
    detail: "The CLI uploads the shots and the server diffs them when the build is finalised.",
  },
];

/** Where the project's shots are diffed (ob 1727): one place per project, from the next build on. */
function DiffLocationForm({
  projectId,
  saved,
  hydrated,
}: {
  projectId: string;
  saved: DiffLocation;
  hydrated: boolean;
}) {
  const router = useRouter();
  const [chosen, setChosen] = useState<DiffLocation>(saved);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await saveDiffLocation({ data: { projectId, location: chosen } });
      await router.invalidate();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card data-testid="diff-location">
      <Stack gap="md">
        <Stack gap="xs">
          <SectionHeading>Diff location</SectionHeading>
          <Text>
            Where this project&apos;s shots are compared with their baselines. Every shot of a build
            is measured in the same place; a CI build whose result is missing or wrong errors, and
            is never diffed on the server instead.
          </Text>
        </Stack>
        <RadioGroup
          name="diff-location"
          label="Compare shots in"
          value={chosen}
          onChange={(value) => {
            const location = LOCATIONS.find((l) => l.value === value);
            if (location) setChosen(location.value);
          }}
        >
          {LOCATIONS.map((l) => (
            <Radio key={l.value} value={l.value} label={l.label} hint={l.detail} />
          ))}
        </RadioGroup>
        {chosen !== saved && (
          <Callout tone="warn" title="Builds will not be comparable">
            Builds before and after a switch were measured in different places and may not be
            consistent: a CI run and the server can disagree at the edges. Compare builds from the
            same side of the switch.
          </Callout>
        )}
        <ButtonGroup>
          <Button disabled={!hydrated} busy={busy && "Saving…"} onClick={() => void save()}>
            Save diff location
          </Button>
        </ButtonGroup>
      </Stack>
    </Card>
  );
}

type Token = Awaited<ReturnType<typeof getProjectSettings>>["tokens"][number];

/** Every token the project has issued: a revoked one stays listed, greyed. */
export function TokenTable({ tokens, hydrated }: { tokens: Token[]; hydrated: boolean }) {
  const router = useRouter();
  const [revoking, setRevoking] = useState<string | null>(null);
  const revoke = async (tokenId: string) => {
    setRevoking(tokenId);
    try {
      await revokeToken({ data: { tokenId } });
      await router.invalidate();
    } finally {
      setRevoking(null);
    }
  };
  if (tokens.length === 0) {
    return (
      <Text tone="muted" data-testid="no-tokens">
        No tokens yet. Issue one above, then upload with it.
      </Text>
    );
  }
  return (
    <Table label="Project tokens">
      <TableHead>
        <TableRow>
          <TableHeaderCell>Name</TableHeaderCell>
          <TableHeaderCell>Token</TableHeaderCell>
          <TableHeaderCell>Created</TableHeaderCell>
          <TableHeaderCell>Last used</TableHeaderCell>
          <TableHeaderCell>Status</TableHeaderCell>
          <TableHeaderCell align="end" label="Actions" />
        </TableRow>
      </TableHead>
      <TableBody>
        {tokens.map((t) => {
          const tone = t.revokedAt ? "muted" : undefined;
          return (
            <TableRow key={t.id}>
              <TableCell tone={t.revokedAt ? "muted" : "strong"}>{t.name}</TableCell>
              <TableCell mono tone={tone}>
                {t.prefix}…
              </TableCell>
              <TableCell tone={tone} title={t.createdAt.toISOString()}>
                {formatDateTime(t.createdAt)}
              </TableCell>
              <TableCell tone={tone}>
                {t.lastUsedAt ? formatDateTime(t.lastUsedAt) : "never"}
              </TableCell>
              <TableCell>
                <Pill dot tone={t.revokedAt ? "neutral" : "positive"}>
                  {t.revokedAt ? "revoked" : "active"}
                </Pill>
              </TableCell>
              <TableCell align="end">
                {!t.revokedAt && (
                  <Button
                    variant="outline"
                    disabled={!hydrated}
                    busy={revoking === t.id && "Revoking…"}
                    onClick={() => void revoke(t.id)}
                    tone="danger"
                  >
                    Revoke
                  </Button>
                )}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}
