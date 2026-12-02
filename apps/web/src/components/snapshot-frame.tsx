import { type PointerEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { OutlineRegion } from "@slashsuite/ui-react";
import type { Crop } from "../../../../packages/engine/src/report-crop.ts";
import { useRegionNote } from "#/components/ai-notes";
import type { DiffRegion, DiffResult, IgnoreRect } from "#/db/schema";
import { keyed } from "#/lib/keyed";

/** How big a shot is drawn: fitted to its pane, at its own pixels, or cropped to the change. */
export type Scale = "fit" | "actual" | "zoom";

export const REGION_COLOURS: Record<DiffRegion["kind"], string> = {
  change: "#dc2626",
  noise: "#d97706",
  shift: "#2563eb",
  moved: "#16a34a",
};

/**
 * The stored regions over an image `width`×`height` px. They are in the overlap's px, which starts
 * at the top-left of both shots, so the same boxes sit right on either one.
 */
export function RegionBoxes({
  width,
  height,
  regions,
}: {
  width: number;
  height: number;
  regions: DiffRegion[];
}) {
  return (
    <svg
      aria-label="Measured regions"
      role="img"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      className="pointer-events-none absolute inset-0 h-full w-full"
    >
      {keyed(regions, (r) => `${r.x},${r.y},${r.w},${r.h}`).map(({ item: region, key }) => (
        <RegionBox key={key} region={region} />
      ))}
    </svg>
  );
}

/** A box's title after its kind: a moved block says how it moved, the rest their changed px. */
function regionWhat(region: DiffRegion): string {
  if (region.kind === "moved") return region.why ?? "moved intact";
  return `${region.changedPixels} px${region.why ? ` · ${region.why}` : ""}`;
}

/** One region's box; its title carries the model's label and sentence when it gave one (ob 1473). */
function RegionBox({ region }: { region: DiffRegion }) {
  const note = useRegionNote(region);
  const ai = note ? ` · AI ${note.label}: ${note.explanation}` : "";
  return (
    <rect
      data-kind={region.kind}
      data-ai-label={note?.label}
      x={region.x}
      y={region.y}
      width={region.w}
      height={region.h}
      fill={REGION_COLOURS[region.kind]}
      fillOpacity={0.12}
      stroke={REGION_COLOURS[region.kind]}
      strokeWidth={2}
      strokeDasharray={region.kind === "moved" ? "6 4" : undefined}
      vectorEffect="non-scaling-stroke"
    >
      {/* One string: a title of several text nodes does not hydrate (React #418). */}
      <title>{`${region.kind}: ${regionWhat(region)}${ai}`}</title>
    </rect>
  );
}

/** A crop is never blown up past this, so a three-pixel change does not fill the screen. */
const MAX_ZOOM = 6;

/**
 * The height a fitted shot may take: the screen under the app header and the shot's bar, less the
 * viewer's controls row and the pane label above the image. Set on the viewer (`SnapshotViewer`).
 */
const STAGE_HEIGHT_VAR = "--stage-h";

/** The kit's `RegionFrame` draws a 1px border round the image: 2px across, 2px down. */
const FRAME_BORDER = 2;

/**
 * Fit: the largest size that fits both the pane's width and the stage's height, and never more than
 * `MAX_ZOOM` times the shot's own pixels, as Zoom is capped. Pixelated once it is drawn above 1x, so
 * a small shot blown up shows its pixels rather than a blur; a shot drawn smaller is left smooth.
 */
function FitBox({
  width,
  height,
  fitTo,
  children,
}: {
  width: number;
  height: number | null;
  fitTo: FitTo | null;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [upscaled, setUpscaled] = useState(false);
  useEffect(() => {
    const box = ref.current;
    if (!box || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(([entry]) => {
      // The box holds the frame's border as well as the image.
      if (entry) setUpscaled(entry.contentRect.width > width + FRAME_BORDER + 0.5);
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [width]);
  // Scaled as the larger box of the pair would be, so both sides of a pair share one scale. The
  // image keeps its aspect inside the frame's border, so the border is taken off each bound before
  // the ratio and added back to the width.
  const boundW = fitTo?.width ?? width;
  const boundH = fitTo?.height ?? height;
  const border = `${FRAME_BORDER}px`;
  const bounds = [
    `calc((100% - ${border}) * ${width / boundW} + ${border})`,
    `${width * MAX_ZOOM + FRAME_BORDER}px`,
  ];
  if (boundH)
    bounds.push(
      `calc((var(${STAGE_HEIGHT_VAR}, 100dvh) - ${border}) * ${width / boundH} + ${border})`,
    );
  return (
    <div
      ref={ref}
      data-scale="fit"
      data-upscaled={upscaled}
      className={upscaled ? "[&_img]:[image-rendering:pixelated]" : undefined}
      style={{ width: `min(${bounds.join(", ")})` }}
    >
      {children}
    </div>
  );
}

/**
 * The box a pair is fitted into at Fit: the wider and the taller of the two shots. Side by side, each
 * pane is fitted as if it held that box, so a shot that grew is drawn at the same scale as the one
 * it is compared with, and the same element is the same size on either side.
 */
export type FitTo = { width: number; height: number };

/** One side's measured size, for `Viewport`; nulls when nothing measured it. */
export function viewportSize(result: DiffResult | null, side: "main" | "branch") {
  if (!result) return { width: null, height: null };
  return side === "main"
    ? { width: result.mainWidth, height: result.mainHeight }
    : { width: result.branchWidth, height: result.branchHeight };
}

/**
 * A window onto something laid out at 100% width with the aspect of a `width` px wide image.
 * `zoom` shows only `crop`, by sizing and offsetting the content like the whole image inside a
 * window shaped like the crop (the report's crop maths, in CSS): nothing is re-rendered or stored.
 * Without a crop, `zoom` is `fit`.
 */
export function Viewport({
  width,
  height,
  fitTo = null,
  scale,
  crop,
  children,
}: {
  /** The image's width in px; null when nothing measured it (a new or removed shot). */
  width: number | null;
  /** The image's height in px, which bounds Fit by the stage's height; null when not measured. */
  height: number | null;
  /** The pair's box, which Fit scales by so the two sides match; null fits the shot on its own. */
  fitTo?: FitTo | null;
  scale: Scale;
  crop: Crop | null;
  children: ReactNode;
}) {
  if (scale === "zoom" && crop && width) {
    return (
      <div
        data-scale="zoom"
        className="relative overflow-hidden"
        style={{ aspectRatio: `${crop.w} / ${crop.h}`, width: `min(100%, ${crop.w * MAX_ZOOM}px)` }}
      >
        <div
          className="absolute [&_img]:[image-rendering:pixelated]"
          style={{
            width: `${(width / crop.w) * 100}%`,
            left: `${(-crop.x / crop.w) * 100}%`,
            top: `${(-crop.y / crop.h) * 100}%`,
          }}
        >
          {children}
        </div>
      </div>
    );
  }
  if (scale === "actual") {
    return (
      <div data-scale="actual" className="max-h-[75vh] overflow-auto">
        <div
          className={width ? undefined : "w-max"}
          style={width ? { width: `${width}px` } : undefined}
        >
          {children}
        </div>
      </div>
    );
  }
  if (width) return <FitBox {...{ width, height, fitTo, children }} />;
  // Nothing measured the shot: it is drawn at its own size, down to the pane's width.
  return (
    <div data-scale="fit" className="w-fit max-w-full">
      {children}
    </div>
  );
}

const FLAG_COLOUR = "#7c3aed";

type Point = { x: number; y: number };

const rectOf = (a: Point, b: Point): IgnoreRect => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  width: Math.abs(a.x - b.x),
  height: Math.abs(a.y - b.y),
});

const clamp = (v: number, max: number) => Math.round(Math.min(Math.max(v, 0), max));

/** The areas reviewers marked when they flagged the detection, dashed so they read as theirs. */
export function FlagMarks({
  width,
  height,
  marks,
}: {
  width: number;
  height: number;
  marks: IgnoreRect[];
}) {
  return (
    <svg
      aria-label="Flagged areas"
      role="img"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      className="pointer-events-none absolute inset-0 h-full w-full"
    >
      {keyed(marks, rectKey).map(({ item: mark, key }) => (
        <rect
          key={key}
          data-testid="flag-mark"
          x={mark.x}
          y={mark.y}
          width={mark.width}
          height={mark.height}
          fill="none"
          stroke={FLAG_COLOUR}
          strokeWidth={2}
          strokeDasharray="6 4"
          vectorEffect="non-scaling-stroke"
        />
      ))}
    </svg>
  );
}

/**
 * Drag a box over an image `width`×`height` px. Pointer positions are turned into the image's own
 * px through the drawn size, so the rect is the same at any scale; a click without a drag is no box.
 */
export function DrawLayer({
  width,
  height,
  onDraw,
}: {
  width: number;
  height: number;
  onDraw: (rect: IgnoreRect) => void;
}) {
  const [start, setStart] = useState<Point | null>(null);
  const [end, setEnd] = useState<Point | null>(null);
  // Where the drag began, read by the move and up handlers. State alone would be read from the
  // render closure, which is stale when a move or up arrives before React has re-rendered.
  const origin = useRef<Point | null>(null);
  const toImage = (event: PointerEvent<HTMLDivElement>): Point => {
    const box = event.currentTarget.getBoundingClientRect();
    return {
      x: clamp(((event.clientX - box.left) / box.width) * width, width),
      y: clamp(((event.clientY - box.top) / box.height) * height, height),
    };
  };
  const live = start && end ? rectOf(start, end) : null;
  return (
    <div
      data-testid="flag-draw"
      aria-label="Drag to mark an area"
      className="absolute inset-0 cursor-crosshair touch-none"
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        const at = toImage(event);
        origin.current = at;
        setStart(at);
        setEnd(at);
      }}
      onPointerMove={(event) => {
        if (origin.current) setEnd(toImage(event));
      }}
      onPointerUp={(event) => {
        const rect = origin.current ? rectOf(origin.current, toImage(event)) : null;
        origin.current = null;
        setStart(null);
        setEnd(null);
        if (rect && rect.width > 0 && rect.height > 0) onDraw(rect);
      }}
    >
      {live && <FlagMarks width={width} height={height} marks={[live]} />}
    </div>
  );
}

/** Where an ignore area came from: drawn in the review UI, or uploaded with the shot. */
export type IgnoreSource = "UI" | "config" | "manifest";

export type IgnoreArea = { rect: IgnoreRect; source: IgnoreSource };

const rectKey = (r: IgnoreRect) => `${r.x},${r.y},${r.width},${r.height}`;

/**
 * The areas left out of the diff over an image `width`×`height` px, hatched and labelled with where
 * each came from. Placed in percent of the image, so they sit right at any scale.
 */
export function IgnoreAreas({
  width,
  height,
  areas,
}: {
  width: number;
  height: number;
  areas: IgnoreArea[];
}) {
  return (
    <>
      {keyed(areas, (a) => `${a.source} ${rectKey(a.rect)}`).map(
        ({ item: { rect, source }, key }) => (
          <OutlineRegion
            key={key}
            rect={rect}
            within={{ width, height }}
            label={source}
            hatched
            data-testid="ignore-box"
            data-source={source}
          />
        ),
      )}
    </>
  );
}
