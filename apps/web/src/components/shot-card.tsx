import { Card, Cluster, ClusterGrow, Pill, Stack, Text } from "@slashsuite/ui-react";
import { changeCrop } from "../../../../packages/engine/src/report-crop.ts";
import { IDENTICAL_NOTE } from "../../../../packages/engine/src/identical-note.ts";
import { a11yLine } from "#/components/a11y";
import { REGION_COLOURS } from "#/components/snapshot-frame";
import { movedSuffix, regionCounts } from "#/lib/region-counts";
import { type Composition, findingsLine } from "#/components/composition";
import type { SnapshotView } from "#/db/review";
import { labelSummary } from "#/components/ai-notes";
import { FlakyBadge } from "#/components/flake";
import { ReviewChip } from "#/components/ui";
import { formatNumber } from "#/lib/format";
import {
  awaitsDecision,
  awaitsReason,
  groupOf,
  holdsChange,
  skippedFlaky,
} from "#/lib/snapshot-groups";
import { type ShotLabel, shownChips } from "#/lib/shot-label";
import { THUMB_RATIO, tallShotSize, thumbWindow, wholePageChange } from "#/lib/thumb-crop";
import { hrefTo } from "#/lib/href";

const THUMB_BOX = "w-full overflow-hidden rounded-md bg-slate-100";
/** Centres what the box holds: a thumbnail is never drawn past 1x, so a small shot sits in the middle. */
const THUMB_FRAME = `${THUMB_BOX} flex items-center justify-center`;

/**
 * The whole shot, never cut and never past its natural size: a small story shot scaled up to
 * fill the card was soft and lost its sides. Capped by its own box, so the box is the drawn image.
 */
function WholeShot({ src }: { src: string }) {
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      className="max-h-full max-w-full object-scale-down"
      data-testid="shot-thumb-image"
    />
  );
}

/** A thumbnail is as wide as its card and 16:10, whatever the shot or its crop (PS-419). */
const THUMB_STYLE = { aspectRatio: String(THUMB_RATIO) };

/** The change crop a thumbnail zooms on; null when it draws the whole shot. */
function cropOf(shot: SnapshotView) {
  const result = shot.diffResult;
  return shot.diffStatus === "changed" && result
    ? changeCrop(result.regions, result.width, result.height)
    : null;
}

/**
 * A new shot, a changed one with no box to zoom on, or a change that spans the page (a tint over
 * all of it hides the shot; the row says so with WholePageBadge, beside the name): the whole shot.
 */
const drawsWholeShot = (shot: SnapshotView) =>
  !shot.diffResult || !cropOf(shot) || wholePageChange(shot);

/**
 * A whole shot so tall that, drawn whole in the 16:10 box, it is a thin strip (a 1280x8000 page at
 * about 40 px wide): the build card shows its top at the card's width instead, cut at the bottom.
 * Null for every other shot, and when nothing knows the shot's size.
 */
function tallTopOf(shot: SnapshotView) {
  return drawsWholeShot(shot) ? tallShotSize(shot) : null;
}

/** A tall shot's top, as wide as the card but never past 1x, top aligned and cut by the box. */
function TallTop({ src, width }: { src: string; width: number }) {
  return (
    <div className={THUMB_BOX} style={THUMB_STYLE} data-testid="shot-thumb" data-crop="top">
      <img
        src={src}
        alt=""
        loading="lazy"
        className="mx-auto block w-full"
        style={{ maxWidth: `${width}px` }}
        data-testid="shot-thumb-image"
      />
    </div>
  );
}

/**
 * The change, cropped from the branch shot with the measured boxes drawn on it. The server holds no
 * crop: this is the stored branch image seen through a window shaped like `changeCrop` (the
 * report's own maths, over the stored regions), so nothing new is written. The inner `<svg>` is
 * the window that clips; the outer one fits it to the card, shrinking it to fit but never growing it
 * past 1x, so a small shot stays sharp and sits centred in the 16:10 box.
 */
export function ShotThumb({
  shot,
  src,
  tallTop = false,
}: {
  shot: SnapshotView;
  src: string | undefined;
  /** Show a tall whole shot by its top (the build card); the list rows keep the whole shot. */
  tallTop?: boolean;
}) {
  if (!src) {
    return <div className={THUMB_BOX} style={THUMB_STYLE} data-testid="shot-thumb-missing" />;
  }
  const result = shot.diffResult;
  const crop = cropOf(shot);
  const tall = tallTop ? tallTopOf(shot) : null;
  if (tall) return <TallTop src={src} width={tall.width} />;
  if (!result || !crop || drawsWholeShot(shot)) {
    return (
      <div className={THUMB_FRAME} style={THUMB_STYLE} data-testid="shot-thumb">
        <WholeShot src={src} />
      </div>
    );
  }
  const view = thumbWindow(crop, result.height);
  return (
    <div className={THUMB_FRAME} style={THUMB_STYLE} data-testid="shot-thumb">
      {/* At most the window's own size: one CSS px per shot px, never stretched past it. */}
      <svg
        viewBox={`0 0 ${view.w} ${view.h}`}
        preserveAspectRatio="xMidYMid meet"
        className="size-full"
        style={{ maxWidth: `${view.w}px`, maxHeight: `${view.h}px` }}
        data-testid="shot-thumb-crop"
        role="img"
        aria-label="The changed region, cropped"
      >
        <svg
          x={0}
          y={0}
          width={view.w}
          height={view.h}
          viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}
          overflow="hidden"
        >
          <image href={src} width={result.branchWidth} height={result.branchHeight} />
          {result.regions
            .filter((region) => region.kind === "change" || region.kind === "moved")
            .map((region) => (
              <rect
                key={`${region.kind}-${region.x}-${region.y}-${region.w}-${region.h}`}
                data-kind={region.kind}
                x={region.x}
                y={region.y}
                width={region.w}
                height={region.h}
                {...(region.kind === "moved" ? MOVED_BOX : CHANGE_BOX)}
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
              />
            ))}
        </svg>
      </svg>
    </div>
  );
}

/**
 * "Most of the page changed", for a shot whose thumbnail is the whole shot because the change spans
 * it. Drawn beside the shot's name, never over the picture, where it would cover the shot's own content.
 */
export function WholePageBadge({ shot }: { shot: Parameters<typeof wholePageChange>[0] }) {
  if (!wholePageChange(shot)) return null;
  return <Pill data-testid="shot-thumb-badge">Most of the page changed</Pill>;
}

/** "Top of a tall shot", beside the name of a card whose thumbnail shows only the shot's top. */
function TallTopBadge() {
  return <Pill data-testid="shot-thumb-tall">Top of a tall shot</Pill>;
}

/** The thumbnail's boxes: red for a change, the calm dashed outline of the viewer for a moved block. */
const CHANGE_BOX = { fill: "rgba(239, 68, 68, 0.2)", stroke: "#ef4444" };
const MOVED_BOX = { fill: "none", stroke: REGION_COLOURS.moved, strokeDasharray: "6 4" };

/** A new shot has no baseline to compare with; in the project's first build it is the baseline. */
const newLine = (baseline: boolean) =>
  baseline ? "sets the baseline" : "no baseline: not compared";

/** An unchanged shot that carries the branch's open change (ob 1712): no change here, one to decide. */
const CARRIED = "no change since the branch's last build; its change is still open";

/**
 * An unchanged shot whose change from the default branch was accepted on an earlier build of this
 * branch (ob 1722): "no change" alone would read as identical to the default branch.
 */
function approvedEarlierLine(shot: SnapshotView): string | null {
  const approved = shot.approvedEarlier;
  if (!approved) return null;
  const by = approved.reviewedBy ? ` by ${approved.reviewedBy}` : "";
  const moved = approved.mainChangedSince ? ` · ${approved.defaultBranch} has changed since` : "";
  return `no change since build ${approved.commitSha.slice(0, 7)} · change from ${approved.defaultBranch} approved${by}${moved}`;
}

/** An unchanged native shot of a twin key the web side changed (PS-297): nothing differs here, yet it was not looked at since. */
const STALE = "no change here; the web twin changed, so this native shot needs a review";

const unchangedLine = (shot: SnapshotView) => {
  if (awaitsReason(shot) === "stale") return STALE;
  if (awaitsDecision(shot)) return CARRIED;
  const settled = shot.diffResult?.settledBy ? IDENTICAL_NOTE : "no change";
  return approvedEarlierLine(shot) ?? (shot.carriedFrom ? CARRIED : settled);
};

/** "N px in B boxes", and how many blocks moved intact. */
function changedLine(result: NonNullable<SnapshotView["diffResult"]>) {
  const { boxes, moved } = regionCounts(result);
  const inBoxes = `${formatNumber(result.changedPixels)} px in ${boxes} box${boxes === 1 ? "" : "es"}`;
  return { measuredAny: boxes + moved > 0, changed: `${inBoxes}${movedSuffix(moved)}` };
}

/** The measured change, in the words the reviewer needs; nothing invented. */
export function measured(shot: SnapshotView, baseline: boolean): string {
  if (shot.diffStatus === "new") return newLine(baseline);
  if (shot.diffStatus === "removed") return "in the baseline only";
  if (shot.diffStatus === null) {
    return groupOf(shot) === "unmeasured" ? "not measured" : "not compared: needs a new baseline";
  }
  const result = shot.diffResult;
  if (!result) return "not compared";
  if (shot.diffStatus === "unchanged") return unchangedLine(shot);
  const { measuredAny, changed } = changedLine(result);
  if (result.sizeChanged) {
    const sizes = `${result.mainWidth}×${result.mainHeight} → ${result.branchWidth}×${result.branchHeight}`;
    return measuredAny ? `${changed} · size changed ${sizes}` : `size changed ${sizes}`;
  }
  return changed;
}

function GapsLine({ composition }: { composition: Composition | null | undefined }) {
  if (!composition) return null;
  return (
    <Text tone="muted" data-testid="shot-gaps">
      {findingsLine(composition)}
    </Text>
  );
}

function A11yLine({ diff }: { diff: SnapshotView["a11yDiff"] }) {
  const line = a11yLine(diff);
  if (!line) return null;
  return (
    <Text tone="muted" data-testid="shot-a11y">
      {line}
    </Text>
  );
}

/** The judge's sentence (ob 1745) and the AI's labels, above the measured line, which always follows them. */
function ShotNotes({ shot }: { shot: SnapshotView }) {
  return (
    <>
      {shot.changeNote && (
        <Text data-testid="shot-change-note">
          <Text as="span" tone="muted">
            Judge (local model):{" "}
          </Text>
          {shot.changeNote}.
        </Text>
      )}
      {shot.aiReview && (
        <Text data-testid="shot-ai-labels">
          <Text as="span" tone="muted">
            AI:{" "}
          </Text>
          {labelSummary(shot.aiReview.regions)}
        </Text>
      )}
      {!shot.aiReview && shot.aiPending && (
        <Text tone="muted" data-testid="shot-ai-pending">
          AI: explaining…
        </Text>
      )}
    </>
  );
}

/**
 * The shot's name as one title: the component muted and the story strong on the same line, so a
 * name the labeller split ("Actions button with" / "Count") still reads as one. It wraps at a word
 * onto a second line at most and truncates after that.
 */
function ShotTitle({ name, label }: { name: string; label: ShotLabel }) {
  return (
    <Text lines={2} title={name} data-testid="shot-title">
      {label.component && (
        <>
          <Text as="span" tone="muted" data-testid="shot-component">
            {label.component}
          </Text>{" "}
        </>
      )}
      <Text as="span" strong data-testid="shot-story">
        {label.story}
      </Text>
    </Text>
  );
}

const NOTHING_SHARED: readonly string[] = [];

/** The card's chips: the tall-shot cue, the whole-page badge and the variants; none, no row. */
function ChipsRow({ shot, chips, tall }: { shot: SnapshotView; chips: string[]; tall: boolean }) {
  if (chips.length === 0 && !wholePageChange(shot) && !tall) return null;
  return (
    <Cluster gap="xs" data-testid="shot-chips">
      {tall && <TallTopBadge />}
      <WholePageBadge shot={shot} />
      {chips.map((chip) => (
        <Pill key={chip}>{chip}</Pill>
      ))}
    </Cluster>
  );
}

/**
 * One changed or new shot as a card: the crop, a readable name, its variants and its review. The
 * chips in `shared` are said once above the grid, so the card leaves them out.
 */
export function ShotCard({
  projectId,
  buildId,
  shot,
  label,
  src,
  baseline,
  shared = NOTHING_SHARED,
}: {
  projectId: string;
  buildId: string;
  shot: SnapshotView;
  label: ShotLabel;
  src: string | undefined;
  baseline: boolean;
  shared?: readonly string[];
}) {
  const line = measured(shot, baseline);
  const chips = shownChips(shot, label).filter((chip) => !shared.includes(chip));
  // The cue follows the picture: no picture, no cut to name.
  const tall = src !== undefined && tallTopOf(shot) !== null;
  return (
    // The card is the grid cell's only child, so the grid stretches it to its row's height; the
    // cell's own min-w-0 keeps a long name from widening the column.
    <Card
      data-testid="snapshot-row"
      size="sm"
      badge={
        shot.flakeId ? (
          <FlakyBadge projectId={projectId} flakeId={shot.flakeId} skipped={skippedFlaky(shot)} />
        ) : undefined
      }
      href={hrefTo("/projects/$projectId/builds/$buildId/snapshots/$snapshotId", {
        projectId,
        buildId,
        snapshotId: shot.id,
      })}
    >
      <Stack gap="xs">
        <ShotThumb shot={shot} src={src} tallTop />
        <Cluster gap="xs" align="start" justify="between">
          <ClusterGrow>
            <ShotTitle name={shot.name} label={label} />
          </ClusterGrow>
          {!baseline && (holdsChange(shot) || shot.reviewState !== "pending") && (
            <ReviewChip state={shot.reviewState} by={shot.reviewedBy} />
          )}
        </Cluster>
        <ChipsRow shot={shot} chips={chips} tall={tall} />
        <ShotNotes shot={shot} />
        <Text tone="muted">{line}</Text>
        <GapsLine composition={shot.composition} />
        <A11yLine diff={shot.a11yDiff} />
      </Stack>
    </Card>
  );
}
