import { Breadcrumbs, Callout, FullBleedLayout, Stack } from "@slashsuite/ui-react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";
import { AiExplanation, RegionNotesProvider } from "#/components/ai-notes";
import { A11yPanel } from "#/components/a11y";
import { CompositionFocus, CompositionPanel } from "#/components/composition";
import { DiffOverride } from "#/components/diff-override";
import { FlagPanel, useFlagDraft } from "#/components/detection-flag";
import { FlakePanel } from "#/components/flake";
import { EdgeWarning, IgnoreBoxes, useIgnoreDraft } from "#/components/ignore-boxes";
import { RerunShot } from "#/components/rerun";
import type { PanelToggle } from "#/components/snapshot-controls";
import { ShortcutHelp, ShotHeading, StickyRail, ViewerBar } from "#/components/snapshot-panels";
import { linkToBuild } from "#/components/snapshot-base-link";
import { SidePanel } from "#/components/snapshot-side-panel";
import { SnapshotViewer, useViewState, type ViewState } from "#/components/snapshot-viewer";
import { buildCrumb, orgCrumb, projectCrumbs } from "#/components/crumbs";
import { Page } from "#/components/ui";
import type { ShotRef } from "#/db/change-set";
import { formatNumber, formatPercent } from "#/lib/format";
import { ignoreAreas } from "#/lib/ignore-areas";
import { shotLabeller } from "#/lib/shot-label";
import { skippedFlaky } from "#/lib/snapshot-groups";
import { type CommitRef, type DecisionState, useDecision } from "#/lib/use-decision";
import { useRefreshWhile } from "#/lib/use-refresh-while";
import { useReviewKeys } from "#/lib/use-review-keys";
import { useWalk } from "#/lib/use-walk";
import { usePanelFold } from "#/lib/use-panel-fold";
import { basesOf } from "#/lib/viewer-bases";
import { getSnapshotPage, reviewShot } from "#/server/fns";
import { titled } from "#/lib/page-title";

type ShotPage = Awaited<ReturnType<typeof getSnapshotPage>>;

export const Route = createFileRoute("/projects/$projectId/builds/$buildId_/snapshots/$snapshotId")(
  {
    loader: ({ params }) =>
      getSnapshotPage({
        data: {
          projectId: params.projectId,
          buildId: params.buildId,
          snapshotId: params.snapshotId,
        },
      }),
    head: ({ loaderData }) => titled(loaderData?.snapshot.name, loaderData?.project.name),
    component: SnapshotPage,
  },
);

/** The decision hook, wired to this shot's server call and routes. */
function useShotDecision(data: ShotPage, reviewable: boolean) {
  const projectId = data.project.id;
  const buildId = data.build.id;
  const snapshotId = data.snapshot.id;
  const navigate = useNavigate();
  const go = useCallback(
    (shot: ShotRef) =>
      void navigate({
        to: "/projects/$projectId/builds/$buildId/snapshots/$snapshotId",
        params: shot,
      }),
    [navigate],
  );
  const review = useCallback(
    (state: DecisionState) =>
      // Only an accept moves on to another shot, so only an accept asks where to.
      reviewShot({ data: { projectId, snapshotId, state, next: state === "accepted" } }),
    [projectId, snapshotId],
  );
  const toBuild = useCallback(
    () =>
      void navigate({
        to: "/projects/$projectId/builds/$buildId",
        params: { projectId, buildId },
      }),
    [navigate, projectId, buildId],
  );
  const toCommit = useCallback(
    (commit: CommitRef) =>
      void navigate({ to: "/projects/$projectId/commits/$sha", params: commit }),
    [navigate],
  );
  return useDecision({ reviewable, review, go, toBuild, toCommit });
}

function DecisionError({ error }: { error: string | null }) {
  if (!error) return null;
  return <Callout tone="danger">{error}</Callout>;
}

/**
 * Mark flaky shows while no flaky shot is open; the others need a server diff of a shot still there
 * (the guards at the top of RerunShot, DiffOverride and IgnoreBoxes: keep this in step with them).
 */
const hasTools = ({ flake, project, snapshot }: ShotPage) =>
  !flake || (project.diffLocation === "server" && snapshot.diffStatus !== "removed");

/** The side panel's tools: re-run, mark flaky (when no flaky shot is open), thresholds and ignore areas. */
function ShotTools({
  data,
  ignore,
}: {
  data: ShotPage;
  ignore: ReturnType<typeof useIgnoreDraft>;
}) {
  const { project, build, snapshot } = data;
  return (
    <>
      <RerunShot project={project} build={build} snapshot={snapshot} />
      {!data.flake && <Flake data={data} />}
      <DiffOverride {...data} />
      <IgnoreBoxes {...data} draft={ignore} />
    </>
  );
}

function Flake({ data }: { data: ShotPage }) {
  return (
    <FlakePanel
      projectId={data.project.id}
      snapshot={data.snapshot}
      flake={data.flake}
      skipped={skippedFlaky(data.snapshot)}
    />
  );
}

/** The right-hand column: the side panel, the flag and an open flaky shot on top, the rest under Tools. */
function SideColumn({
  data,
  flag,
  ignore,
  reviewable,
}: {
  data: ShotPage;
  flag: ReturnType<typeof useFlagDraft>;
  ignore: ReturnType<typeof useIgnoreDraft>;
  reviewable: boolean;
}) {
  const { project, build, snapshot } = data;
  return (
    <StickyRail>
      <SidePanel
        projectId={project.id}
        buildId={build.id}
        snapshot={snapshot}
        options={data.diffOptions}
        reviewable={reviewable}
        status={build.status}
        metrics={data.metrics}
        twins={data.twins}
        tools={hasTools(data) ? <ShotTools data={data} ignore={ignore} /> : null}
      >
        <FlagPanel
          projectId={project.id}
          snapshotId={snapshot.id}
          flags={data.flags}
          draft={flag}
        />
        {data.flake && <Flake data={data} />}
      </SidePanel>
    </StickyRail>
  );
}

function ShotCrumbs({ data }: { data: ShotPage }) {
  const { org, project, build, snapshot } = data;
  return (
    <Breadcrumbs
      items={[
        orgCrumb(org),
        ...projectCrumbs(project),
        buildCrumb(project.id, build),
        snapshot.name,
      ]}
    />
  );
}

/**
 * The centre column: the model's explanation of the change directly above the viewer, on every
 * width and however the panel is folded, the viewer, and the composition and accessibility
 * findings. On a tall shot whose first change sits below the first screen, the change wins: the
 * viewer scrolls the page once to it (`OpenOnChange`), and the explanation is a scroll up.
 */
function ViewerStage({
  data,
  error,
  flag,
  ignore,
  ignored,
  view,
  panel,
}: {
  data: ShotPage;
  error: string | null;
  flag: ReturnType<typeof useFlagDraft>;
  ignore: ReturnType<typeof useIgnoreDraft>;
  ignored: ReturnType<typeof ignoreAreas>;
  view: ViewState;
  panel: PanelToggle | null;
}) {
  const { snapshot, images, project, build } = data;
  const bases = basesOf(
    { branch: build.branch, baselineBuild: data.baselineBuild, snapshot, images },
    { number: formatNumber, percent: formatPercent },
    linkToBuild(project.id),
  );
  return (
    <Stack gap="sm">
      <DecisionError error={error} />
      <EdgeWarning result={snapshot.diffResult} />
      <CompositionFocus>
        <AiExplanation snapshot={snapshot} />
        <RegionNotesProvider notes={snapshot.aiReview?.regions ?? []}>
          <SnapshotViewer
            snapshotId={snapshot.id}
            bases={bases}
            name={snapshot.name}
            mainUrl={images.main}
            branchUrl={images.branch}
            diffUrl={images.diff}
            result={snapshot.diffResult}
            removed={snapshot.diffStatus === "removed"}
            composition={snapshot.composition}
            marks={flag.marks}
            onDraw={flag.onDraw ?? ignore.onDraw}
            ignored={ignored}
            view={view}
            panel={panel}
          />
        </RegionNotesProvider>
        <CompositionPanel composition={snapshot.composition} />
        <A11yPanel diff={snapshot.a11yDiff} />
      </CompositionFocus>
    </Stack>
  );
}

function SnapshotPage() {
  const data = Route.useLoaderData();
  const { project, build, snapshot, previousId, nextId, names } = data;
  const reviewable = build.status === "changes" || build.status === "passed";
  const { busy, error, decide } = useShotDecision(data, reviewable);
  const [help, setHelp] = useState(false);
  const flag = useFlagDraft(snapshot.id, data.flags, snapshot.diffResult !== null);
  const ignore = useIgnoreDraft(snapshot.id);
  const ignored = ignoreAreas(snapshot, data.uploadedIgnore, ignore.rect);
  const view = useViewState();
  // The flag form and the ignore tools live in the panel, so it stays while they are in use.
  const { folded, toggle } = usePanelFold(
    view,
    flag.open || ignore.drawing || ignore.rect !== null,
  );
  const label = useMemo(() => shotLabeller(names)(snapshot.name), [names, snapshot.name]);
  useRefreshWhile(snapshot.aiPending);

  const go = useWalk(project.id, build.id);
  const openHelp = useCallback(() => setHelp(true), []);
  useReviewKeys({
    canDecide: reviewable,
    nextId,
    previousId,
    go,
    decide,
    help: openHelp,
    helpOpen: help,
  });

  const crumbs = <ShotCrumbs data={data} />;
  const actions = {
    onPrevious: previousId ? () => go(previousId) : null,
    onNext: nextId ? () => go(nextId) : null,
    onAccept: () => decide("accepted"),
    onReject: () => decide("rejected"),
    onFlag: flag.toggle,
    flagOpen: flag.open,
    onHelp: openHelp,
  };
  return (
    <Page bleed>
      {/* On a phone the breadcrumbs, the title, the chips and the tools scroll away above the bar,
          which keeps only the counter and the decision; from sm they all sit in the bar. */}
      <div className="px-4 pt-2 sm:hidden">
        <Stack gap="xs">
          {crumbs}
          <ShotHeading {...data} label={label} actions={actions} />
        </Stack>
      </div>
      <FullBleedLayout
        padded
        bar={
          <ViewerBar
            {...data}
            breadcrumbs={crumbs}
            label={label}
            reviewable={reviewable}
            busy={busy}
            actions={actions}
          />
        }
        asideLabel="Review panel"
        aside={
          folded ? null : (
            <SideColumn data={data} flag={flag} ignore={ignore} reviewable={reviewable} />
          )
        }
      >
        <ViewerStage
          data={data}
          error={error}
          flag={flag}
          ignore={ignore}
          ignored={ignored}
          view={view}
          panel={toggle}
        />
      </FullBleedLayout>
      {help && <ShortcutHelp onClose={() => setHelp(false)} />}
    </Page>
  );
}
