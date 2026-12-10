import { type ReactNode, useEffect, useRef } from "react";
import {
  ButtonGroup,
  Cluster,
  ClusterGrow,
  Dialog,
  Kbd,
  KeyValue,
  KeyValueList,
  MetaList,
  Stack,
  SubsectionHeading,
  Text,
} from "@slashsuite/ui-react";
import { ReviewChip, StatusBadge, useHydrated } from "#/components/ui";
import { DecideNote } from "#/components/decide-note";
import { decideBlock } from "#/lib/decide-block";
import {
  type BarActions,
  Decide,
  FlagButton,
  HelpButton,
  Walk,
} from "#/components/snapshot-bar-actions";
import type { BuildView, SnapshotView } from "#/db/review";
import { formatDateTime } from "#/lib/format";
import { usePhone } from "#/lib/use-phone";
import { type ShotLabel, titleWords, variantChips } from "#/lib/shot-label";

/** Every key the page answers to, for the `?` list. */
const SHORTCUTS: [string, string][] = [
  ["j", "Next shot"],
  ["k", "Previous shot"],
  ["a", "Accept this shot"],
  ["r", "Reject this shot"],
  ["?", "Show these shortcuts"],
  ["Esc", "Close this list"],
];

type Review = { index: number | null; total: number };

function reviewText(review: Review): string {
  if (review.index !== null) return `change ${review.index} of ${review.total}`;
  if (review.total === 0) return "nothing to review";
  return `not to review · ${review.total} with a change`;
}

/** The readable name, cut to one line, with the raw key as its tooltip. */
function ShotTitle({ snapshot, label }: { snapshot: SnapshotView; label: ShotLabel }) {
  const title = label.component ? `${label.component} · ${label.story}` : label.story;
  // `lines` makes the text its own tooltip unless a `title` is given; the kit reads one at run time
  // but its heading types leave `title` out, so the raw key goes in untyped.
  const rawKey: object = { title: snapshot.name };
  return (
    <SubsectionHeading as="h1" size="md" lines={1} {...rawKey}>
      {title}
    </SubsectionHeading>
  );
}

/**
 * The shot's own variant: its colour scheme and viewport, once, for both panes (a shot has
 * exactly one of each), then the chips its name carries. "mode" keeps the scheme apart from a
 * Storybook theme chip.
 */
function variantWords(snapshot: SnapshotView, label: ShotLabel): string[] {
  return [`${titleWords(snapshot.theme)} mode`, snapshot.viewport, ...variantChips(label)];
}

/** Where this shot sits: the build's status and this shot's decision, side by side. */
function StatusPair({ build, snapshot }: Pick<ShotHeadingProps, "build" | "snapshot">) {
  return (
    <Cluster gap="xs">
      <StatusBadge status={build.status} />
      <ReviewChip state={snapshot.reviewState} by={snapshot.reviewedBy} />
    </Cluster>
  );
}

/**
 * One quiet run of what describes the shot (mode, viewport, its variants, its place in the build
 * and when it was reviewed), as the build page's cards show them, then Flag detection and the key list.
 */
function MetaRow({
  snapshot,
  label,
  position,
  total,
  actions,
}: Pick<ShotHeadingProps, "snapshot" | "label" | "position" | "total"> & { actions: BarActions }) {
  return (
    <Cluster gap="xs" align="center" justify="between">
      <MetaList data-testid="shot-meta">
        {variantWords(snapshot, label).map((word) => (
          <span key={word}>{word}</span>
        ))}
        <span data-testid="position">{`shot ${position} of ${total}`}</span>
        {snapshot.reviewedAt && <span>{formatDateTime(snapshot.reviewedAt)}</span>}
      </MetaList>
      <ButtonGroup>
        <FlagButton actions={actions} />
        <HelpButton actions={actions} />
      </ButtonGroup>
    </Cluster>
  );
}

/** The CSS variable the sticky bar's height is published under, for what sticks below it. */
const BAR_HEIGHT_VAR = "--shot-bar";

/**
 * The root's scroll padding, also published as a variable, and the attribute that marks the sticky
 * bar. The header and the bar sit inside that padding while they stick, so focusing one of their
 * controls (a Tab, or a key on Next shot) scrolled the page up by it, and a back navigation then
 * returned to the wrong place. styles.css cancels the padding for what they hold.
 */
const CLEAR_LINE_VAR = "--clear-line";
const SHOT_BAR_ATTR = "data-shot-bar";

/**
 * Publishes the sticky bar's height as `--shot-bar` on the layout that holds it, so the pane
 * labels and the side rail can stick right under the bar however far it wraps. The bar is the
 * `StickyBar` around this component; the layout is its parent, which React does not style.
 */
function usePublishBarHeight() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const bar = ref.current?.parentElement;
    const layout = bar?.parentElement;
    if (!bar || !layout) return undefined;
    const root = document.documentElement;
    const header = document.querySelector("header");
    bar.setAttribute(SHOT_BAR_ATTR, "");
    const publish = () => {
      layout.style.setProperty(BAR_HEIGHT_VAR, `${bar.offsetHeight}px`);
      const clear = `${clearLine(bar, header)}px`;
      root.style.scrollPaddingTop = clear;
      root.style.setProperty(CLEAR_LINE_VAR, clear);
    };
    publish();
    // The header can grow after load (a wrapped line, a late font) without the bar changing size,
    // so both are watched. Where there is no ResizeObserver, the first measure stands.
    if (typeof ResizeObserver === "undefined") return () => clearBarHeight(bar, layout, root);
    const observer = new ResizeObserver(publish);
    // Border box: a header that grows by its padding, not its content, still counts.
    observer.observe(bar, { box: "border-box" });
    if (header) observer.observe(header, { box: "border-box" });
    return () => {
      observer.disconnect();
      clearBarHeight(bar, layout, root);
    };
  }, []);
  return ref;
}

/** Undoes what `usePublishBarHeight` set, when the bar leaves the page. */
function clearBarHeight(bar: HTMLElement, layout: HTMLElement, root: HTMLElement) {
  bar.removeAttribute(SHOT_BAR_ATTR);
  layout.style.removeProperty(BAR_HEIGHT_VAR);
  root.style.removeProperty("scroll-padding-top");
  root.style.removeProperty(CLEAR_LINE_VAR);
}

/**
 * Where a focused or scrolled-to control must stop, in px from the top of the viewport: below the
 * app header, below the bar where it sticks (its computed `top` plus its height, wherever the page
 * is scrolled now), and below a pane label that sticks under the bar. The root's own style cannot
 * read the variables these live in (they sit on the shell and the layout), so it is set in px.
 */
function clearLine(bar: HTMLElement, header: HTMLElement | null): number {
  const barBottom = (Number.parseFloat(getComputedStyle(bar).top) || 0) + bar.offsetHeight;
  const labels = Array.from(document.querySelectorAll<HTMLElement>("[data-testid='pane-label']"));
  const label = Math.max(0, ...labels.map((el) => el.offsetHeight));
  return Math.max(barBottom, header?.getBoundingClientRect().bottom ?? 0) + label;
}

/**
 * The side rail's content, from lg where the rail sits beside the image: it sticks under the bar,
 * so a tall shot does not leave the column empty. One taller than what is left scrolls inside itself.
 */
export function StickyRail({ children }: { children: ReactNode }) {
  return (
    <div className="lg:sticky lg:top-[calc(var(--app-header,0px)+var(--shot-bar,6rem)+1rem)] lg:max-h-[calc(100vh-var(--app-header,0px)-var(--shot-bar,6rem)-2rem)] lg:-m-1 lg:overflow-y-auto lg:p-1">
      {children}
    </div>
  );
}

type ShotHeadingProps = {
  build: BuildView["build"];
  snapshot: SnapshotView;
  label: ShotLabel;
  position: number;
  total: number;
  review: Review;
};

/**
 * On a phone, what the bar gives up: the title, where the shot sits, what describes it, Flag
 * detection and the key list. It sits in the page above the viewer and scrolls away, so the bar
 * keeps only the review position, previous and next, and the decision.
 */
export function ShotHeading({ actions, ...props }: ShotHeadingProps & { actions: BarActions }) {
  if (usePhone() === false) return null;
  return (
    <Stack gap="xs">
      <ShotTitle snapshot={props.snapshot} label={props.label} />
      <StatusPair build={props.build} snapshot={props.snapshot} />
      <MetaRow {...props} actions={actions} />
    </Stack>
  );
}

/**
 * The bar that stays on screen, read in one order: what this shot is, where it sits in the review,
 * then what to do. From sm it is the breadcrumbs; the title, the status pair, the review position,
 * previous and next, Reject and Accept; then the quiet run of what describes the shot, with Flag
 * detection and the key list at its end. The review position counts the changed shots; the build
 * position ("shot N of M", in the quiet run), the whole j/k walk.
 *
 * On a phone it keeps only what a reviewer needs while comparing: the review position, previous
 * and next, Reject and Accept. The rest is `ShotHeading`'s, in the page, and the breadcrumbs sit
 * above it, so the sticky part stays short and covers little of the screen.
 */
export function ViewerBar({
  breadcrumbs,
  reviewable,
  busy,
  error,
  actions,
  ...props
}: ShotHeadingProps & {
  breadcrumbs: ReactNode;
  reviewable: boolean;
  busy: boolean;
  /** A refused decision: shown in the bar, so it stays in view on a scrolled page. */
  error: string | null;
  actions: BarActions;
}) {
  const hydrated = useHydrated();
  const block = decideBlock({ hydrated, reviewable, busy, status: props.build.status });
  const ref = usePublishBarHeight();
  const phone = usePhone();
  return (
    <div ref={ref} data-testid="viewer-bar" className="relative">
      {phone !== true && (
        <div className="hidden sm:block">
          <Stack gap="xs">
            {breadcrumbs}
            <Cluster gap="sm" align="center" justify="between">
              {/* The title keeps at least 17rem and gives way first: a long one truncates, never the build status or the review state. */}
              <ClusterGrow minWidth="md">
                <ShotTitle snapshot={props.snapshot} label={props.label} />
              </ClusterGrow>
              <StatusPair build={props.build} snapshot={props.snapshot} />
              <Cluster gap="sm" align="center">
                <Text as="span" data-testid="review-position" tone="muted" numeric>
                  {reviewText(props.review)}
                </Text>
                <ButtonGroup>
                  <Walk onPrevious={actions.onPrevious} onNext={actions.onNext} />
                  <Decide actions={actions} blocked={block !== null} />
                </ButtonGroup>
              </Cluster>
            </Cluster>
            <MetaRow {...props} actions={actions} />
          </Stack>
        </div>
      )}
      {phone !== false && (
        <div className="sm:hidden">
          <Cluster gap="xs" align="center" justify="between">
            <Text as="span" data-testid="review-position" tone="muted" numeric>
              {reviewText(props.review)}
            </Text>
            <ButtonGroup>
              <Walk onPrevious={actions.onPrevious} onNext={actions.onNext} />
              <Decide actions={actions} blocked={block !== null} />
            </ButtonGroup>
          </Cluster>
        </div>
      )}
      <DecideNote block={block} error={error} />
    </div>
  );
}

/** The `?` list, on the kit's `Dialog`: the page goes inert, and its Close button, Esc and a click on the scrim close it. */
export function ShortcutHelp({ onClose }: { onClose: () => void }) {
  return (
    <Dialog title="Keyboard shortcuts" width="sm" onClose={onClose}>
      <KeyValueList>
        {SHORTCUTS.map(([key, what]) => (
          <KeyValue key={key} label={what}>
            <Kbd>{key}</Kbd>
          </KeyValue>
        ))}
      </KeyValueList>
    </Dialog>
  );
}
