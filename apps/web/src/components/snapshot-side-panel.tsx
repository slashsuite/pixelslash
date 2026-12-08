import {
  Caption,
  Disclosure,
  KeyValue,
  KeyValueList,
  Overline,
  Stack,
  TextLink,
  Text,
} from "@slashsuite/ui-react";
import type { Metrics } from "@slashsuite/pixelslash-engine/metrics-entry";
import { hrefTo } from "#/lib/href";
import type { ReactNode } from "react";
import { IDENTICAL_NOTE } from "../../../../packages/engine/src/identical-note.ts";
import { WEB_SERVER_PLATFORM } from "../../../../packages/engine/src/native.ts";
import { MetricsPanel } from "#/components/metrics-panel";
import { Options } from "#/components/diff-options-list";
import { Provenance } from "#/components/provenance";
import { TwinsRow } from "#/components/twins";
import type { SnapshotView } from "#/db/review";
import type { DiffOptions } from "#/db/schema";
import { formatDateTime, formatNumber, formatPercent } from "#/lib/format";
import { regionCounts } from "#/lib/region-counts";
import { awaitsDecision, differsFromMainOnly, mainDifference } from "#/lib/snapshot-groups";
import type { TwinEntry } from "#/lib/twins";
import type { Base } from "#/lib/viewer-bases";

/** The comparison the viewer shows: the Measured blocks say what it measured. */
type Shown = Pick<Base, "own" | "result" | "summary">;
type Measured = { snapshot: SnapshotView; shown: Shown };

function sizeLine(result: NonNullable<SnapshotView["diffResult"]>, main: string, branch: string) {
  if (result.settledBy) return `${IDENTICAL_NOTE}; both shots are ${main}.`;
  if (!result.sizeChanged)
    return `Both shots are ${main}; compared at ${result.width}×${result.height}.`;
  return `Main ${main} · Branch ${branch} · compared at ${result.width}×${result.height} (the overlap). The rest was not painted as changed.`;
}

/** Both sizes whenever they differ; the overlap is what the diff measured (invariant 1). */
function SizeLine({ snapshot, shown }: Measured) {
  const { result } = shown;
  let line = "Not compared: this shot has no baseline in a matching environment.";
  if (snapshot.diffStatus === "removed")
    line = "Removed: not compared. The baseline image is shown; it never blocks the build.";
  if (snapshot.diffStatus === "new")
    line = "No baseline: this shot is new, so nothing was compared.";
  if (snapshot.rebaselineNeeded)
    line = "Not compared: the baseline came from a different environment.";
  // Main's own comparison has no result only when main has no such shot, which its summary says.
  if (!shown.own && shown.summary) line = shown.summary;
  if (result) {
    const main = `${result.mainWidth}×${result.mainHeight}`;
    const branch = `${result.branchWidth}×${result.branchHeight}`;
    line = sizeLine(result, main, branch);
  }
  return (
    <Text data-testid="sizes" tone="muted">
      {line}
    </Text>
  );
}

/**
 * The top of the panel: what the diff measured, or that it measured nothing (an unmeasured shot is
 * never "0 changed"). The size line is here whenever the sizes differ, so the overlap note is never
 * behind a disclosure (invariant 1).
 */
function Summary({ snapshot, shown }: Measured) {
  const { result } = shown;
  let body: ReactNode;
  if (!result) {
    body = (
      <>
        <Text strong>Not measured</Text>
        {shown.own && snapshot.diffError && (
          <Text data-testid="diff-error" tone="danger">
            {snapshot.diffError}
          </Text>
        )}
      </>
    );
  } else if (result.settledBy) {
    body = <Text strong>Not measured: identical bytes</Text>;
  } else {
    const { boxes, moved } = regionCounts(result);
    body = (
      <KeyValueList>
        <KeyValue label="Changed px">
          <span data-testid="changed-px">
            {`${formatNumber(result.changedPixels)} (${formatPercent(result.changedPixels, result.width * result.height)})`}
          </span>
        </KeyValue>
        <KeyValue label="Changed regions">{boxes}</KeyValue>
        {moved > 0 ? <KeyValue label="Moved intact">{moved}</KeyValue> : null}
      </KeyValueList>
    );
  }
  return (
    <Stack as="section" gap="xs">
      <Overline as="h2" tone="muted">
        Measured
      </Overline>
      {body}
      {topSize(result) && <SizeLine snapshot={snapshot} shown={shown} />}
    </Stack>
  );
}

/** The size line sits in the summary unless it only restates matching sizes of a measured diff. */
const topSize = (result: Shown["result"]) =>
  !result || result.sizeChanged || Boolean(result.settledBy);

/**
 * The rest of what the diff measured, and who measured it: in Details. Who is stored for the shot's
 * own diff only, so main's separate comparison leaves it out.
 */
function MeasuredDetails({ snapshot, shown }: Measured) {
  const { result } = shown;
  const counts = result && !result.settledBy;
  if (!counts && !(shown.own && snapshot.measuredBy)) return null;
  return (
    <Stack as="section" gap="xs">
      <Overline as="h2" tone="muted">
        Measured
      </Overline>
      <KeyValueList>
        {counts && (
          <>
            <KeyValue label="Anti-aliased px">{formatNumber(result.antialiasedPixels)}</KeyValue>
            <KeyValue label="Ignored px">{formatNumber(result.ignoredPixels)}</KeyValue>
            <KeyValue label="Specks dropped">
              {result.specks.count} ({formatNumber(result.specks.pixels)} px)
            </KeyValue>
            <KeyValue label="Compared at">{`${result.width}×${result.height}`}</KeyValue>
          </>
        )}
        {shown.own && <Provenance snapshot={snapshot} />}
      </KeyValueList>
      {!topSize(result) && <SizeLine snapshot={snapshot} shown={shown} />}
    </Stack>
  );
}

/** Where the shot was taken. The colour scheme is the capture's media query, not a theme. */
function Environment({ snapshot }: { snapshot: SnapshotView }) {
  return (
    <Stack as="section" gap="xs">
      <Overline as="h2" tone="muted">
        Captured in
      </Overline>
      <KeyValueList>
        <KeyValue label="Platform">{snapshot.platform}</KeyValue>
        {/* A native shot's renderer is a device, never a browser (PS-293). */}
        <KeyValue label={snapshot.platform === WEB_SERVER_PLATFORM ? "Browser" : "Device"}>
          {snapshot.browser}
        </KeyValue>
        <KeyValue label="Viewport">{snapshot.viewport}</KeyValue>
        {snapshot.scale !== null && <KeyValue label="Scale">{snapshot.scale}×</KeyValue>}
        <KeyValue label="Colour scheme">
          <Caption as="span" data-testid="color-scheme" mono>
            prefers-color-scheme: {snapshot.theme}
          </Caption>
        </KeyValue>
      </KeyValueList>
    </Stack>
  );
}

/** The shot card's rule: a shot still awaiting a decision reads as carried, never as approved earlier. */
const approvedNow = (snapshot: SnapshotView) =>
  snapshot.approvedEarlier !== null && !awaitsDecision(snapshot);

/** A carried difference only main shows: no earlier build holds a change to link to. */
function MainDifference({ snapshot }: { snapshot: SnapshotView }) {
  return (
    <Stack as="section" gap="xs">
      <Overline as="h2" tone="muted">
        Difference from main
      </Overline>
      <Text>This shot {mainDifference(snapshot)}.</Text>
    </Stack>
  );
}

/**
 * An unchanged shot that carries the branch's open change (ob 1712): it was compared with the
 * branch's previous shot, which holds the change; a decision here is a decision there too.
 */
function Carried({ projectId, snapshot }: { projectId: string; snapshot: SnapshotView }) {
  // A carried change that was accepted since reads as approved earlier instead (ob 1722).
  const { carriedFrom, carriedFromBuild, carriedFromCommit } = snapshot;
  if (!carriedFrom || approvedNow(snapshot)) return null;
  if (differsFromMainOnly(snapshot)) return <MainDifference snapshot={snapshot} />;
  return (
    <Stack as="section" gap="xs" data-testid="carried">
      <Overline as="h2" tone="muted">
        Carried change
      </Overline>
      <Text>
        No change since the branch's last build, whose change against the accepted baseline is still
        open. Accepting or rejecting here decides it on both builds.
      </Text>
      {carriedFromBuild && (
        <Text>
          <TextLink
            href={hrefTo("/projects/$projectId/builds/$buildId/snapshots/$snapshotId", {
              projectId,
              buildId: carriedFromBuild,
              snapshotId: carriedFrom,
            })}
          >
            See the change
          </TextLink>
          {carriedFromCommit && (
            <>
              {" "}
              on{" "}
              <Caption as="span" mono>
                {carriedFromCommit.slice(0, 7)}
              </Caption>
            </>
          )}
        </Text>
      )}
    </Stack>
  );
}

/**
 * An unchanged shot whose change from the default branch was accepted on an earlier build of the
 * branch (ob 1722): the diff here is against that shot, so the change itself is shown there.
 */
function ApprovedEarlier({ projectId, snapshot }: { projectId: string; snapshot: SnapshotView }) {
  const approved = snapshot.approvedEarlier;
  if (!approved || !approvedNow(snapshot)) return null;
  return (
    <Stack as="section" gap="xs" data-testid="approved-earlier">
      <Overline as="h2" tone="muted">
        Approved earlier
      </Overline>
      <Text>
        Approved on build{" "}
        <Caption as="span" mono>
          {approved.commitSha.slice(0, 7)}
        </Caption>
        {approved.reviewedBy && <> by {approved.reviewedBy}</>}
        {approved.reviewedAt && <>, {formatDateTime(approved.reviewedAt)}</>}. No change since, but
        this shot still differs from {approved.defaultBranch}.
        {approved.mainChangedSince && (
          <>
            {" "}
            {approved.defaultBranch} has changed since that approval, so it was given against an
            older {approved.defaultBranch}.
          </>
        )}
      </Text>
      <TextLink
        data-testid="approved-earlier-link"
        href={hrefTo("/projects/$projectId/builds/$buildId/snapshots/$snapshotId", {
          projectId,
          buildId: approved.buildId,
          snapshotId: approved.snapshotId,
        })}
      >
        See the change against {approved.defaultBranch}
      </TextLink>
    </Stack>
  );
}

export function SidePanel({
  projectId,
  buildId,
  snapshot,
  shown,
  options,
  reviewable,
  status,
  metrics,
  twins,
  tools,
  children,
}: {
  projectId: string;
  buildId: string;
  snapshot: SnapshotView;
  shown: Shown;
  options: DiffOptions;
  reviewable: boolean;
  status: string;
  /** The layout metrics file (PS-294); null when the shot has none, and then nothing is shown. */
  metrics?: Metrics | null;
  /** This shot's twins on the other platforms (PS-295); null or absent when none is in play. */
  twins?: TwinEntry | null;
  /** Re-run, mark flaky, thresholds and ignore areas: collapsed under Tools; null when none apply. */
  tools?: ReactNode;
  /** The detection flags and an open flaky shot, above the fold: a second reviewer reads them before deciding. */
  children?: ReactNode;
}) {
  return (
    <Stack>
      {!reviewable && (
        <Text tone="muted">This build is {status}; a new build is needed to review it.</Text>
      )}
      <Summary snapshot={snapshot} shown={shown} />
      <Carried projectId={projectId} snapshot={snapshot} />
      <ApprovedEarlier projectId={projectId} snapshot={snapshot} />
      <TwinsRow projectId={projectId} buildId={buildId} entry={twins ?? null} />
      {children}
      <Stack gap="xs">
        <Disclosure
          summary={
            <Text strong as="span">
              Details
            </Text>
          }
        >
          <Stack>
            <MeasuredDetails snapshot={snapshot} shown={shown} />
            <Environment snapshot={snapshot} />
            <Options snapshot={snapshot} options={options} />
          </Stack>
        </Disclosure>
        <MetricsPanel metrics={metrics ?? null} />
        {tools && (
          <Disclosure
            summary={
              <Text strong as="span">
                Tools
              </Text>
            }
          >
            <Stack>{tools}</Stack>
          </Disclosure>
        )}
      </Stack>
    </Stack>
  );
}
