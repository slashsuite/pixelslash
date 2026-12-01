import {
  createContext,
  useContext,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { Caption, Legend, ListRow, Stack, SubsectionHeading, Text } from "@slashsuite/ui-react";
import {
  GAP_COLOUR,
  MAX_FINDINGS,
  SPECIAL_COLOUR,
  gapReason,
  type Composition,
  type Gap,
  type SpecialCase,
} from "@slashsuite/pixelslash-engine/composition-entry";
import { keyed } from "#/lib/keyed";

export type { Composition };

/**
 * A composition-only project's findings on one shot (ob 1850): the elements styled outside the
 * library ("gaps") and the ones declared custom ("special cases"). Measured from the branch's DOM at
 * capture; nothing here is recomputed.
 */

type Rect = { x: number; y: number; width: number; height: number };

const place = (r: Rect, width: number, height: number) => ({
  left: `${(r.x / width) * 100}%`,
  top: `${(r.y / height) * 100}%`,
  width: `${(r.width / width) * 100}%`,
  height: `${(r.height / height) * 100}%`,
});

/** One finding, as a box and its list row know each other by. */
type Finding = { kind: "gap" | "special"; index: number };

const FocusContext = createContext<{
  focus: Finding | null;
  setFocus: (f: Finding | null) => void;
}>({ focus: null, setFocus: () => {} });

/** Shares the finding under the pointer between the boxes on the shot and the rows under it. */
export function CompositionFocus({ children }: { children: ReactNode }) {
  const [focus, setFocus] = useState<Finding | null>(null);
  const value = useMemo(() => ({ focus, setFocus }), [focus]);
  return <FocusContext.Provider value={value}>{children}</FocusContext.Provider>;
}

const isFocused = (focus: Finding | null, kind: Finding["kind"], index: number) =>
  focus?.kind === kind && focus.index === index;

/** A composition-only shot's findings in a line: the gaps, and the special cases when there are any. */
export function findingsLine({ library, gaps, special }: Composition): string {
  const gap = `${gaps.length} ${gaps.length === 1 ? "gap" : "gaps"} not from ${library}`;
  return special.length > 0 ? `${gap} · ${special.length} special` : gap;
}

/** Hex colour `hex` at `alpha` (0-255) as an 8-digit hex. */
const tint = (hex: string, alpha: number) => `${hex}${alpha.toString(16).padStart(2, "0")}`;

/** The legend for the boxes: what each colour is, with how many on this shot. */
export function CompositionLegend({ composition }: { composition: Composition }) {
  const { library, gaps, special } = composition;
  return (
    <Legend
      aria-label="Composition legend"
      items={[
        { label: `Not from ${library}`, tone: "warn", detail: gaps.length },
        { label: "Special case", tone: "accent", swatch: "dashed", detail: special.length },
      ]}
    />
  );
}

/** The findings' boxes over the branch image `width`×`height` px: gaps in amber, special cases dashed in violet. */
export function CompositionBoxes({
  width,
  height,
  composition,
}: {
  width: number;
  height: number;
  composition: Composition;
}) {
  const { focus, setFocus } = useContext(FocusContext);
  const box = (
    kind: Finding["kind"],
    i: number,
    colour: string,
    dashed: boolean,
  ): CSSProperties => ({
    borderColor: colour,
    borderStyle: dashed ? "dashed" : "solid",
    backgroundColor: tint(colour, isFocused(focus, kind, i) ? 0x66 : 0x1f),
    zIndex: isFocused(focus, kind, i) ? 1 : undefined,
  });
  return (
    <>
      {keyed(composition.gaps, (gap) => `g:${gap.selector}`).map(({ item: gap, key }, i) => (
        <div
          key={key}
          data-testid="gap-box"
          title={`${gap.selector}: ${gapReason(gap, composition.library)}`}
          className="pointer-events-auto absolute border-2"
          style={{ ...place(gap.box, width, height), ...box("gap", i, GAP_COLOUR, false) }}
          onMouseEnter={() => setFocus({ kind: "gap", index: i })}
          onMouseLeave={() => setFocus(null)}
        />
      ))}
      {keyed(composition.special, (s) => `s:${s.selector}`).map(({ item: s, key }, i) => (
        <div
          key={key}
          data-testid="special-box"
          title={`${s.selector}: ${s.reason}`}
          className="pointer-events-auto absolute border-2"
          style={{ ...place(s.box, width, height), ...box("special", i, SPECIAL_COLOUR, true) }}
          onMouseEnter={() => setFocus({ kind: "special", index: i })}
          onMouseLeave={() => setFocus(null)}
        />
      ))}
    </>
  );
}

/** What a list row needs to light with its box on the shot, and to light the box in turn. */
function useRowFocus(finding: Finding) {
  const { focus, setFocus } = useContext(FocusContext);
  const focused = isFocused(focus, finding.kind, finding.index);
  return {
    highlighted: focused,
    "data-focused": focused || undefined,
    onPointerEnter: () => setFocus(finding),
    onPointerLeave: () => setFocus(null),
  };
}

function GapItem({ gap, index, library }: { gap: Gap; index: number; library: string }) {
  const row = useRowFocus({ kind: "gap", index });
  return (
    <li>
      <ListRow size="sm" {...row}>
        <Caption as="code" mono>
          {gap.selector}
        </Caption>
        <Text>{gapReason(gap, library)}</Text>
      </ListRow>
    </li>
  );
}

function SpecialItem({ special, index }: { special: SpecialCase; index: number }) {
  const row = useRowFocus({ kind: "special", index });
  return (
    <li>
      <ListRow size="sm" {...row}>
        <Caption as="code" mono>
          {special.selector}
        </Caption>
        <Text>{special.reason}</Text>
      </ListRow>
    </li>
  );
}

/**
 * The two lists under the shot, full width: they describe Branch, and a column under Main would
 * read as Main's. Nothing for a project that is not composition-only.
 */
export function CompositionPanel({ composition }: { composition: Composition | null }) {
  if (!composition) return null;
  const { library, gaps, special, omitted } = composition;
  return (
    <Stack as="section" gap="sm" aria-label="Composition">
      {omitted ? (
        <Text tone="muted">
          {omitted} more past the cap of {MAX_FINDINGS} a shot were not kept.
        </Text>
      ) : null}
      <div>
        <SubsectionHeading as="h2" size="sm">
          {library} gaps on Branch ({gaps.length})
        </SubsectionHeading>
        {gaps.length === 0 ? (
          <Text tone="muted">Everything styled here comes from {library}.</Text>
        ) : (
          <Stack as="ul" divided aria-label={`${library} gaps`}>
            {keyed(gaps, (gap) => gap.selector).map(({ item: gap, key }, i) => (
              <GapItem key={key} gap={gap} index={i} library={library} />
            ))}
          </Stack>
        )}
      </div>
      <div>
        <SubsectionHeading as="h2" size="sm">
          Special cases on Branch ({special.length})
        </SubsectionHeading>
        {special.length === 0 ? (
          <Text tone="muted">Nothing on this shot is declared custom.</Text>
        ) : (
          <Stack as="ul" divided aria-label="Special cases">
            {keyed(special, (s) => s.selector).map(({ item: s, key }, i) => (
              <SpecialItem key={key} special={s} index={i} />
            ))}
          </Stack>
        )}
      </div>
    </Stack>
  );
}
