import { type ReactNode, useMemo, useState } from "react";
import {
  Button,
  Card,
  CardGrid,
  Cluster,
  ListRow,
  MetaList,
  Pill,
  Section,
  Stack,
  Tabs,
  Text,
} from "@slashsuite/ui-react";
import { aiFiltered } from "#/components/ai-notes";
import { ShotCard, measured } from "#/components/shot-card";
import { ReviewChip } from "#/components/ui";
import type { SnapshotView } from "#/db/review";
import { BUILD_TABS, type BuildTab } from "#/lib/build-tabs";
import { type ShotLabel, sharedChips, shotLabeller } from "#/lib/shot-label";
import { GROUP_LABEL, type SnapshotGroup, reviewGroupOf } from "#/lib/snapshot-groups";
import { hrefTo } from "#/lib/href";
import { viewportLabel } from "#/lib/viewport-label";

export function BuildTabs({
  projectId,
  buildId,
  active,
  counts,
}: {
  projectId: string;
  buildId: string;
  active: BuildTab;
  counts: Record<BuildTab, number>;
}) {
  return (
    <Tabs
      label="Shots in this build"
      value={active}
      items={BUILD_TABS.map((tab) => ({
        value: tab.id,
        label: tab.label,
        count: counts[tab.id],
        href: hrefTo(
          "/projects/$projectId/builds/$buildId",
          { projectId, buildId },
          { search: { tab: tab.id } },
        ),
        "data-testid": `tab-${tab.id}`,
        "data-in-place": true,
      }))}
    />
  );
}

function ShotRows({
  projectId,
  buildId,
  rows,
  baseline,
}: {
  projectId: string;
  buildId: string;
  rows: SnapshotView[];
  baseline: boolean;
}) {
  return (
    <Card flush>
      <Stack as="ul" divided>
        {rows.map((shot) => (
          <li key={shot.id} data-testid="snapshot-row">
            <ListRow
              trailing={
                !baseline &&
                shot.reviewState !== "pending" && (
                  <ReviewChip state={shot.reviewState} by={shot.reviewedBy} />
                )
              }
              href={hrefTo("/projects/$projectId/builds/$buildId/snapshots/$snapshotId", {
                projectId,
                buildId,
                snapshotId: shot.id,
              })}
            >
              <Cluster gap="sm">
                <Text as="span" strong>
                  {shot.name}
                </Text>
                <MetaList>
                  {shot.platform}
                  {shot.browser}
                  {viewportLabel(shot.viewport)}
                  {shot.theme}
                </MetaList>
                <Text as="span" tone="muted">
                  {measured(shot, baseline)}
                </Text>
              </Cluster>
            </ListRow>
          </li>
        ))}
      </Stack>
    </Card>
  );
}

function GroupSection({
  group,
  count,
  heading,
  children,
}: {
  group: SnapshotGroup;
  count: number;
  heading: boolean;
  children: ReactNode;
}) {
  if (count === 0) return null;
  return (
    <Section
      data-testid={`group-${group}`}
      gap="xs"
      title={
        heading && (
          <>
            {GROUP_LABEL[group]}{" "}
            <Text as="span" tone="muted">
              ({count})
            </Text>
          </>
        )
      }
    >
      {children}
    </Section>
  );
}

/** Unchanged shots are never the default view: the tab opens on a "show" row, not 138 lines. */
function UnchangedFold({
  projectId,
  buildId,
  rows,
  baseline,
}: {
  projectId: string;
  buildId: string;
  rows: SnapshotView[];
  baseline: boolean;
}) {
  const [shown, setShown] = useState(false);
  return (
    <GroupSection group="unchanged" count={rows.length} heading={false}>
      {shown ? (
        <ShotRows projectId={projectId} buildId={buildId} rows={rows} baseline={baseline} />
      ) : (
        <Button variant="dashed" data-testid="unchanged-show" onClick={() => setShown(true)}>
          {rows.length} unchanged shot{rows.length === 1 ? "" : "s"} are folded away. Show
        </Button>
      )}
    </GroupSection>
  );
}

export function TabBody({
  projectId,
  buildId,
  tab,
  snapshots,
  thumbs,
  baseline,
}: {
  projectId: string;
  buildId: string;
  tab: BuildTab;
  snapshots: SnapshotView[];
  thumbs: Record<string, string>;
  baseline: boolean;
}) {
  const label = useMemo(() => shotLabeller(snapshots.map((shot) => shot.name)), [snapshots]);
  const definition = BUILD_TABS.find((candidate) => candidate.id === tab);
  const groups = definition?.groups ?? [];
  const inGroup = (group: SnapshotGroup) =>
    snapshots.filter((shot) => reviewGroupOf(shot) === group);

  if (groups.every((group) => inGroup(group).length === 0)) {
    return (
      <Text tone="muted" data-testid="tab-empty">
        Nothing in {definition?.label ?? "this tab"}.
      </Text>
    );
  }
  if (tab === "changed" || tab === "new") {
    return (
      <CardGroups
        projectId={projectId}
        buildId={buildId}
        group={tab}
        rows={inGroup(tab)}
        label={label}
        thumbs={thumbs}
        baseline={baseline}
      />
    );
  }
  if (tab === "unchanged") {
    return (
      <UnchangedFold
        projectId={projectId}
        buildId={buildId}
        rows={inGroup("unchanged")}
        baseline={baseline}
      />
    );
  }
  return (
    <Stack gap="lg">
      {groups.map((group) => (
        <GroupSection key={group} group={group} count={inGroup(group).length} heading>
          <ShotRows
            projectId={projectId}
            buildId={buildId}
            rows={inGroup(group)}
            baseline={baseline}
          />
        </GroupSection>
      ))}
    </Stack>
  );
}

/** A changed or new tab's cards; those the project's model auto-passed as noise below, in their own group (ob 1473). */
function CardGroups({
  projectId,
  buildId,
  group,
  rows,
  label,
  thumbs,
  baseline,
}: {
  projectId: string;
  buildId: string;
  group: "changed" | "new";
  rows: SnapshotView[];
  label: (name: string) => ShotLabel;
  thumbs: Record<string, string>;
  baseline: boolean;
}) {
  // Said once above the cards (the AI-filtered ones included), and left off each card.
  const shared = sharedChips(rows, label);
  const cards = (shots: SnapshotView[]) => (
    <CardGrid as="ul" columns="auto" minWidth="md">
      {shots.map((shot) => (
        <ShotCard
          key={shot.id}
          projectId={projectId}
          buildId={buildId}
          shot={shot}
          label={label(shot.name)}
          src={thumbs[shot.id]}
          baseline={baseline}
          shared={shared}
        />
      ))}
    </CardGrid>
  );
  const filtered = rows.filter(aiFiltered);
  return (
    <Stack gap="lg">
      {shared.length > 0 && (
        <Cluster gap="xs" data-testid="shared-chips">
          <Text as="span" tone="muted">
            Every shot:
          </Text>
          {shared.map((chip) => (
            <Pill key={chip}>{chip}</Pill>
          ))}
        </Cluster>
      )}
      <GroupSection group={group} count={rows.length - filtered.length} heading={false}>
        {cards(rows.filter((shot) => !aiFiltered(shot)))}
      </GroupSection>
      {filtered.length > 0 && (
        <Section
          data-testid="group-ai-filtered"
          gap="xs"
          title={
            <>
              AI-filtered{" "}
              <Text as="span" tone="muted">
                ({filtered.length})
              </Text>
            </>
          }
        >
          <Text tone="muted">
            Accepted without a person: the project&apos;s model labelled every changed region noise.
            Open one to reject it.
          </Text>
          {cards(filtered)}
        </Section>
      )}
    </Stack>
  );
}
