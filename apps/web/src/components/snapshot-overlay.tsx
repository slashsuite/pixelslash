import {
  Caption,
  Card,
  Checkbox,
  Cluster,
  EmptyState,
  Legend,
  type LegendItem,
  RegionFrame,
  Stack,
} from "@slashsuite/ui-react";
import { useState } from "react";
import type { Crop } from "../../../../packages/engine/src/report-crop.ts";
import {
  CARD_BORDER,
  FRAME_BORDER,
  RegionBoxes,
  type Scale,
  Viewport,
  widestOf,
} from "#/components/snapshot-frame";
import { useHydrated } from "#/components/ui";
import type { DiffRegion, DiffResult } from "#/db/schema";

/** The swatch tone nearest each kind's box colour in REGION_COLOURS. */
const KINDS = [
  { kind: "change", tone: "danger" },
  { kind: "noise", tone: "warn" },
  { kind: "shift", tone: "info" },
  { kind: "moved", tone: "positive" },
] as const;

/** The top layer's opacity, 0 to 100: held by the viewer so the toolbar's range and the image share it. */
export type OverlayState = { opacity: number; setOpacity: (opacity: number) => void };

export function useOverlay(): OverlayState {
  const [opacity, setOpacity] = useState(50);
  return { opacity, setOpacity };
}

/** The toolbar's half of the overlay: how strongly the top layer (the diff image) covers Branch. */
export function OverlayControls({
  overlay,
  diffUrl,
}: {
  overlay: OverlayState;
  diffUrl: string | null;
}) {
  const hydrated = useHydrated();
  return (
    <label className="flex items-center gap-2">
      <Caption as="span">Opacity</Caption>
      <input
        type="range"
        aria-label="Overlay opacity"
        title={`Top layer at ${overlay.opacity}% opacity`}
        min={0}
        max={100}
        value={overlay.opacity}
        disabled={!hydrated || !diffUrl}
        onChange={(e) => overlay.setOpacity(Number(e.target.value))}
        className="w-32"
      />
      <Caption as="span" numeric>
        {overlay.opacity}%
      </Caption>
    </label>
  );
}

function ShotStack({
  name,
  shown,
  diffUrl,
  showDiff,
  opacity,
  boxes,
}: {
  name: string;
  shown: string | null;
  diffUrl: string | null;
  showDiff: boolean;
  opacity: number;
  boxes: { result: DiffResult; regions: DiffRegion[] } | null;
}) {
  if (!shown) return <EmptyState title="No image to show." />;
  return (
    <RegionFrame src={shown} alt={`${name} with measured regions`}>
      {diffUrl && showDiff && (
        <img
          src={diffUrl}
          alt=""
          data-testid="overlay-top"
          className="pointer-events-none absolute inset-0 w-full"
          style={{ opacity: opacity / 100 }}
        />
      )}
      {boxes && (
        <RegionBoxes
          width={boxes.result.branchWidth}
          height={boxes.result.branchHeight}
          regions={boxes.regions}
        />
      )}
    </RegionFrame>
  );
}

function Controls({
  regions,
  diffUrl,
  showDiff,
  onShowDiff,
}: {
  regions: DiffRegion[];
  diffUrl: string | null;
  showDiff: boolean;
  onShowDiff: (show: boolean) => void;
}) {
  const hydrated = useHydrated();
  const items: LegendItem[] = KINDS.flatMap(({ kind, tone }) => {
    const n = regions.filter((region) => region.kind === kind).length;
    return n === 0 ? [] : [{ label: kind, tone, detail: n }];
  });
  return (
    <Cluster gap="sm">
      <Checkbox
        label="Diff image"
        size="sm"
        checked={showDiff}
        disabled={!hydrated || !diffUrl}
        onChange={(checked) => onShowDiff(checked)}
      />
      <Legend items={items} />
      {!diffUrl && regions.length > 0 && (
        <Caption as="span">
          No diff image for this comparison; the boxes are the measured regions.
        </Caption>
      )}
    </Cluster>
  );
}

/** Branch image, the stored diff image and the measured boxes, all on the same pixel grid. */
export function SnapshotOverlay({
  name,
  mainUrl,
  branchUrl,
  diffUrl,
  result,
  highlight,
  scale,
  crop,
  overlay,
}: {
  name: string;
  mainUrl: string | null;
  branchUrl: string | null;
  diffUrl: string | null;
  result: DiffResult | null;
  highlight: boolean;
  scale: Scale;
  crop: Crop | null;
  overlay: OverlayState;
}) {
  const [showDiff, setShowDiff] = useState(true);
  const regions = result?.regions ?? [];
  // Boxes belong to the comparison, so they are drawn only when there was one.
  const boxes = result && branchUrl && highlight ? { result, regions } : null;
  return (
    <Stack gap="xs">
      <Viewport
        width={result?.branchWidth ?? null}
        pairWidth={widestOf(result)}
        // The frame sits in a card, whose own border is round it too.
        border={FRAME_BORDER + CARD_BORDER}
        scale={scale}
        crop={crop}
      >
        <Card flush>
          <ShotStack
            name={name}
            shown={branchUrl ?? mainUrl}
            diffUrl={diffUrl}
            showDiff={showDiff}
            opacity={overlay.opacity}
            boxes={boxes}
          />
        </Card>
      </Viewport>
      <Controls regions={regions} diffUrl={diffUrl} showDiff={showDiff} onShowDiff={setShowDiff} />
    </Stack>
  );
}
