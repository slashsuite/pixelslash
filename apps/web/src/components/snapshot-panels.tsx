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
  Pill,
  Stack,
  SubsectionHeading,
  Text,
} from "@slashsuite/ui-react";
import { ReviewChip, StatusBadge } from "#/components/ui";
import {
  Actions,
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
function variantPills(snapshot: SnapshotView, label: ShotLabel): string[] {
  return [`${titleWords(snapshot.theme)} mode`, snapshot.viewport, ...variantChips(label)];
}

/** The variant chips, the build's status, and this shot's decision: none of them truncate, so the title gives way. */
function shotMeta(build: BuildView["build"], snapshot: SnapshotView, label: ShotLabel) {
  return [
    ...variantPills(snapshot, label).map((chip) => (
      <Pill key={chip} data-testid="shot-chip">
        {chip}
      </Pill>
    )),
    <StatusBadge key="status" status={build.status} />,
    <ReviewChip key="review-chip" state={snapshot.reviewState} by={snapshot.reviewedBy} />,
  ];
}

/** The CSS variable the sticky bar's height is published under, for what sticks below it. */
const BAR_HEIGHT_VAR = "--shot-bar";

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
    // A focused or scrolled-to control stops below the app header and the bar, not under them.
    // The bar sticks at the header's height (its computed `top`), so the two add up in px: the
    // variables live on the shell and the layout, where the root's own style cannot read them.
    const root = document.documentElement;
    const publish = () => {
      layout.style.setProperty(BAR_HEIGHT_VAR, `${bar.offsetHeight}px`);
      const top = Number.parseFloat(getComputedStyle(bar).top) || 0;
      root.style.scrollPaddingTop = `${top + bar.offsetHeight}px`;
    };
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(bar);
    return () => {
      observer.disconnect();
      layout.style.removeProperty(BAR_HEIGHT_VAR);
      root.style.removeProperty("scroll-padding-top");
    };
  }, []);
  return ref;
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
 * The title, then the chips and counters. In the bar from `sm`; on a phone the page shows it above
 * the viewer (`ShotHeading`), where it scrolls away, and the bar keeps only the review position.
 */
function TitleRow({
  build,
  snapshot,
  label,
  position,
  total,
  review,
  counter,
}: ShotHeadingProps & { counter: boolean }) {
  return (
    <Cluster gap="xs" align="center">
      {/* The title keeps at least 17rem, so beside it only what fits; the rest wraps under it. */}
      <ClusterGrow minWidth="md">
        <ShotTitle snapshot={snapshot} label={label} />
      </ClusterGrow>
      <MetaList separator="none" data-testid="shot-meta">
        {shotMeta(build, snapshot, label)}
        {counter && (
          <Text as="span" data-testid="review-position" tone="muted" numeric>
            {reviewText(review)}
          </Text>
        )}
        <Text as="span" data-testid="position" tone="muted" numeric>
          {`shot ${position} of ${total}`}
        </Text>
      </MetaList>
      {/* The date is the first thing a narrow row gives up: below xl the title keeps the room. It
          sits outside the MetaList, whose item would keep a gap (and could wrap onto a row of
          its own) when the date is hidden. */}
      {snapshot.reviewedAt && (
        <div className="hidden xl:block">
          <Text tone="muted">{formatDateTime(snapshot.reviewedAt)}</Text>
        </div>
      )}
    </Cluster>
  );
}

/**
 * On a phone, what the bar gives up: the title, the chips and counters, Flag detection and the key
 * list. It sits in the page above the viewer and scrolls away, so the bar stays one row.
 */
export function ShotHeading({ actions, ...props }: ShotHeadingProps & { actions: BarActions }) {
  if (usePhone() === false) return null;
  return (
    <Stack gap="xs">
      <TitleRow {...props} counter={false} />
      <Cluster gap="xs">
        <FlagButton actions={actions} />
        <HelpButton actions={actions} />
      </Cluster>
    </Stack>
  );
}

/**
 * The bar that stays on screen: what this shot is, where it sits in the review, and the decision.
 * The review position counts the changed shots; the build position, the whole j/k walk.
 *
 * On a phone it keeps only what a reviewer needs while comparing: the review position, previous
 * and next, Reject and Accept. The rest is `ShotHeading`'s, in the page, and the breadcrumbs sit
 * above it, so the sticky part stays short and covers little of the screen.
 */
export function ViewerBar({
  breadcrumbs,
  reviewable,
  busy,
  actions,
  ...props
}: ShotHeadingProps & {
  breadcrumbs: ReactNode;
  reviewable: boolean;
  busy: boolean;
  actions: BarActions;
}) {
  const why = reviewable
    ? undefined
    : `This build is ${props.build.status}; a new build is needed.`;
  const canDecide = reviewable && !busy;
  const ref = usePublishBarHeight();
  const phone = usePhone();
  return (
    <div ref={ref} data-testid="viewer-bar">
      {phone !== true && (
        <div className="hidden sm:block">
          <Stack gap="xs">
            {breadcrumbs}
            <TitleRow {...props} counter />
            <Cluster gap="xs" justify="end">
              <Actions actions={actions} canDecide={canDecide} why={why} />
            </Cluster>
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
              <Decide actions={actions} canDecide={canDecide} why={why} />
            </ButtonGroup>
          </Cluster>
        </div>
      )}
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
