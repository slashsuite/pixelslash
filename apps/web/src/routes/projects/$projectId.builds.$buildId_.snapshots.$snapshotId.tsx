import { useLayoutMetrics } from "#/components/use-layout-metrics";
import { Breadcrumbs, FullBleedLayout, Stack } from "@slashsuite/ui-react";
import { createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";
import { AiExplanation, RegionNotesProvider } from "#/components/ai-notes";
import { A11yPanel } from "#/components/a11y";
import { CompositionFocus, CompositionPanel } from "#/components/composition";
import { focusDecideNote } from "#/components/decide-note";
import { DiffOverride } from "#/components/diff-override";
import { FlagPanel, useFlagDraft } from "#/components/detection-flag";
import { FlakePanel } from "#/components/flake";
import { EdgeWarning, IgnoreBoxes, useIgnoreDraft } from "#/components/ignore-boxes";
import { RerunShot } from "#/components/rerun";
import type { PanelToggle } from "#/components/snapshot-controls";
import { ShortcutHelp, ShotHeading, StickyRail, ViewerBar } from "#/components/snapshot-panels";
import { SidePanel } from "#/components/snapshot-side-panel";
import { SnapshotViewer } from "#/components/snapshot-viewer";
import { buildCrumb, orgCrumb, projectCrumbs } from "#/components/crumbs";
import { Page } from "#/components/ui";
import type { ShotRef } from "#/db/change-set";
import { shotLabeller } from "#/lib/shot-label";
import { skippedFlaky } from "#/lib/snapshot-groups";
import { useComparison } from "#/components/use-comparison";
import { type CommitRef, type DecisionState, useDecision } from "#/lib/use-decision";
import { useRefreshWhile } from "#/lib/use-refresh-while";
import { useReviewKeys } from "#/lib/use-review-keys";
import { SHOT_PRELOAD_MS, traceNext, useNextShotPrefetch } from "#/lib/use-next-shot-prefetch";
import { shotLocation } from "#/lib/use-walk";
import { usePanelFold } from "#/lib/use-panel-fold";
import { getSnapshotPage, reviewShot } from "#/server/fns";
import { titled } from "#/lib/page-title";

type ShotPage = Awaited<ReturnType<typeof getSnapshotPage>>;

export const Route = createFileRoute("/projects/$projectId/builds/$buildId_/snapshots/$snapshotId")(
  {
    // Remote changes without a local invalidation can be unseen for up to 15 seconds.
    preloadStaleTime: SHOT_PRELOAD_MS,
    preloadGcTime: SHOT_PRELOAD_MS,
    loader: ({ params, abortController }) =>
      getSnapshotPage({
        signal: abortController.signal,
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
  const router = useRouter();
  const invalidate = useCallback(() => router.invalidate(), [router]);
  const go = useCallback(
    (shot: ShotRef) => {
      const target = shotLocation(shot.projectId, shot.buildId, shot.snapshotId);
      traceNext(router, router.buildLocation(target).pathname, false);
      return navigate(target);
    },
    [navigate, router],
  );
  const review = useCallback(
    (state: DecisionState) =>
      // Only an accept moves on to another shot, so only an accept asks where to.
      reviewShot({ data: { projectId, snapshotId, state, next: state === "accepted" } }),
    [projectId, snapshotId],
  );
  const toBuild = useCallback(
    () =>
      navigate({
        to: "/projects/$projectId/builds/$buildId",
        params: { projectId, buildId },
      }),
    [navigate, projectId, buildId],
  );
  const toCommit = useCallback(
    (commit: CommitRef) => navigate({ to: "/projects/$projectId/commits/$sha", params: commit }),
    [navigate],
  );
  const status = data.build.status;
  return useDecision({ reviewable, status, review, invalidate, go, toBuild, toCommit });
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
  metrics,
  data,
  comparison,
  flag,
  ignore,
  reviewable,
}: {
  data: ShotPage;
  comparison: ReturnType<typeof useComparison>;
  flag: ReturnType<typeof useFlagDraft>;
  ignore: ReturnType<typeof useIgnoreDraft>;
  metrics: ReturnType<typeof useLayoutMetrics>;
  reviewable: boolean;
}) {
  const { project, build, snapshot } = data;
  return (
    <StickyRail>
      <SidePanel
        projectId={project.id}
        buildId={build.id}
        snapshot={snapshot}
        shown={comparison.shown}
        options={data.diffOptions}
        reviewable={reviewable}
        status={build.status}
        metrics={metrics}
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
  viewer,
  data,
  comparison,
  flag,
  ignore,
  panel,
}: {
  data: ShotPage;
  comparison: ReturnType<typeof useComparison>;
  flag: ReturnType<typeof useFlagDraft>;
  ignore: ReturnType<typeof useIgnoreDraft>;
  panel: PanelToggle | null;
  viewer: ReturnType<typeof useNextShotPrefetch>["viewer"];
}) {
  const { snapshot, images } = data;
  const { view, bases, shown, ignored } = comparison;
  return (
    <Stack gap="sm">
      <EdgeWarning result={shown.result} />
      <CompositionFocus>
        <AiExplanation snapshot={snapshot} />
        <RegionNotesProvider notes={snapshot.aiReview?.regions ?? []}>
          <div ref={viewer} className="contents">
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
          </div>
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
  const comparison = useComparison(data, ignore.rect);
  // The flag form and the ignore tools live in the panel, so it stays while they are in use.
  const { folded, toggle } = usePanelFold(
    comparison.view,
    flag.open || ignore.drawing || ignore.rect !== null,
  );
  const label = useMemo(() => shotLabeller(names)(snapshot.name), [names, snapshot.name]);
  useRefreshWhile(snapshot.aiPending);

  const { viewer, go } = useNextShotPrefetch(project.id, build.id, snapshot.id, {
    nextId,
    // Overlay can carry over to Next and needs a diff outside the default pair.
    overlay: comparison.view.mode === "overlay",
    enabled: !busy && !error && !snapshot.aiPending,
  });
  const openHelp = useCallback(() => setHelp(true), []);
  useReviewKeys({
    canDecide: reviewable,
    nextId,
    previousId,
    go,
    decide,
    help: openHelp,
    helpOpen: help,
    blocked: focusDecideNote,
  });

  const metrics = useLayoutMetrics(data);
  const parts = { data, comparison, flag, ignore };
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
    <Page bleed="full">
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
            error={error}
            actions={actions}
          />
        }
        asideLabel="Review panel"
        aside={folded ? null : <SideColumn metrics={metrics} {...parts} reviewable={reviewable} />}
      >
        <ViewerStage viewer={viewer} {...parts} panel={toggle} />
      </FullBleedLayout>
      {help && <ShortcutHelp onClose={() => setHelp(false)} />}
    </Page>
  );
}
