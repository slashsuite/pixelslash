/**
 * The diff, with its hot loops in WebAssembly (PS-204; the only diff since PS-210). The Rust in
 * `engines/wasm` unfilters and expands both PNGs, runs the pixel loop, finds the blob boxes and
 * runs the overlay encode's filter pass (PS-205); inflate and deflate stay in the runtime's zlib,
 * and everything after the boxes (merging, noise, shift labels, floors) is `measure`. The
 * chunk walk is `png-walk.ts`, pngjs's reader down to its error messages. There is no JS fallback:
 * a module that will not load or instantiate fails with an error that names it.
 *
 * `wasmDiff` runs it start to end. `wasmDiffBanded` (PS-464) runs the same steps but stops between
 * them, and between bands of the pixel loop, so a server that diffs on the thread that also answers
 * its requests can answer them during a long diff. The steps are one generator, so both give the
 * same result: a band boundary only decides where the loop pauses, never what it computes.
 */
import { constants, deflateSync, inflateSync } from "node:zlib";
import { diffModule } from "#diff-module";
import type { DiffIgnore, DiffOptions, PixelDiff } from "./diff.ts";
import { type DiffExports, isDiffExports } from "./diff-exports.ts";
import { type WasmPhases, timed, untimed } from "./diff-phases.ts";
import type { Raster } from "./diff-probe.ts";
import { clipRects, ignoreMask } from "./ignore-mask.ts";
import { DEFAULT_THRESHOLD, measure, withOverlay } from "./measured.ts";
import { type Png, SIGNATURE, plainChannels, walkPng } from "./png-walk.ts";
import { type Box, DEFAULT_MERGE_DISTANCE, type DiffField } from "./regions.ts";
import { release } from "./release.ts";
import { MAX_YIQ_DELTA } from "./yiq.ts";

/**
 * The inflated lines, `size` bytes, as pngjs inflates them: Adam7 through a plain `inflateSync`,
 * otherwise through its capped inflate, which keeps the first `size` bytes and stops there, so a
 * stream with more data, or cut off after the image, still reads.
 */
function inflateLines(data: Buffer, size: number, interlaced: boolean): Buffer {
  let inflated: Buffer;
  try {
    inflated = inflateSync(data);
  } catch (error) {
    if (interlaced) throw error;
    const flushed = inflateSync(data, { finishFlush: constants.Z_SYNC_FLUSH });
    if (flushed.length < size) throw error;
    inflated = flushed;
  }
  if (inflated.length === 0) throw new Error("bad png - invalid inflate data response");
  if (inflated.length < size) throw new Error("bad png - inflated data is shorter than the image");
  return inflated.length === size ? inflated : inflated.subarray(0, size);
}

/** The first line's filter type pngjs refuses, in the fast path's rows at `raw`. */
function badFilter(wasm: DiffExports, raw: number, stride: number, height: number): number {
  const rows = new Uint8Array(wasm.memory.buffer, raw, stride * height);
  for (let y = 0; y < height; y++) if ((rows[y * stride] ?? 0) > 4) return rows[y * stride] ?? 0;
  return 0;
}

/** The palette copied into wasm memory as RGBA entries (0: none). */
function paletteAt(wasm: DiffExports, png: Png): number {
  if (png.palette.length === 0) return 0;
  const at = alloc(wasm, png.palette.length * 4);
  new Uint8Array(wasm.memory.buffer, at, png.palette.length * 4).set(png.palette.flat());
  return at;
}

/** `decode`'s code for the lines at `raw` taken to RGBA at `rgba`: 0, or the error's code. */
function decodeLines(wasm: DiffExports, png: Png, raw: number, rgba: number): number {
  const { width, height, depth, colour, interlace, palette, trans } = png;
  const [t0 = 0, t1 = 0, t2 = 0] = trans;
  const at = paletteAt(wasm, png);
  const shape = [width, height, depth, colour, interlace] as const;
  return wasm.decode(raw, ...shape, at, palette.length, trans.length, t0, t1, t2, rgba);
}

/** Unfilter and expand the inflated lines at `raw` to RGBA at `rgba`, or throw pngjs's error. */
function expand(wasm: DiffExports, png: Png, raw: number, rgba: number) {
  const { width, height } = png;
  const plain = plainChannels(png);
  if (plain) {
    const code = wasm.unfilter(raw, width, height, plain, rgba);
    if (code === 0) return;
    if (code === 2) throw new Error("diff.wasm: memory is full");
    const filter = badFilter(wasm, raw, width * plain + 1, height);
    throw new Error(`Unrecognised filter type - ${filter}`);
  }
  const code = decodeLines(wasm, png, raw, rgba);
  if (code >= 0x200) throw new Error(`index ${code & 0xff} not in palette`);
  if (code >= 0x100) throw new Error(`Unrecognised filter type - ${code & 0xff}`);
}

/** Decode `bytes` into a fresh RGBA buffer in wasm memory; its address. */
function decodeInto(
  wasm: DiffExports,
  bytes: Buffer,
  phases?: WasmPhases,
): { at: number; width: number; height: number } {
  const scratch = wasm.mark();
  const file = alloc(wasm, bytes.length);
  new Uint8Array(wasm.memory.buffer, file, bytes.length).set(bytes);
  const png = walkPng(bytes, (at, len) => wasm.crc32(file + at, len));
  wasm.rewind(scratch);
  const { width, height, depth, colour, interlace } = png;
  const rgba = alloc(wasm, width * height * 4);
  const lines = wasm.mark();
  const [only] = png.idat;
  const size = wasm.inflated_len(width, height, depth, colour, interlace);
  const data = png.idat.length === 1 && only ? only : Buffer.concat(png.idat);
  const inflated = timed(phases, "decode_inflate", () => inflateLines(data, size, interlace === 1));
  const raw = alloc(wasm, size);
  new Uint8Array(wasm.memory.buffer, raw, size).set(inflated);
  release(inflated);
  timed(phases, "decode_unfilter", () => expand(wasm, png, raw, rgba));
  wasm.rewind(lines);
  return { at: rgba, width, height };
}

/** pngjs's deflate options for `PNG.sync.write`: level 9, Z_RLE, 32 KiB chunks. */
const DEFLATE = { chunkSize: 32 * 1024, level: 9, strategy: 3 };

/**
 * The RGBA overlay at `at` as the PNG `PNG.sync.write` writes, byte for byte: the rows filtered in
 * wasm, deflated in the runtime's zlib with pngjs's options, then IHDR (8-bit RGBA), one IDAT and
 * IEND. Grows the memory, so it runs before any view of it is made.
 */
function encodeOverlay(wasm: DiffExports, at: number, width: number, height: number): Buffer {
  const scratch = wasm.mark();
  const rowsLen = (width * 4 + 1) * height;
  const rows = alloc(wasm, rowsLen);
  if (wasm.filter(at, width, height, rows) !== 0) throw new Error("diff.wasm: memory is full");
  const idat = deflateSync(new Uint8Array(wasm.memory.buffer, rows, rowsLen), DEFLATE);
  wasm.rewind(scratch);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const parts = [
    ["IHDR", ihdr],
    ["IDAT", idat],
    ["IEND", Buffer.alloc(0)],
  ] as const;
  const length = SIGNATURE.length + parts.reduce((sum, [, data]) => sum + 12 + data.length, 0);
  const file = alloc(wasm, length);
  const png = Buffer.from(wasm.memory.buffer, file, length);
  png.set(SIGNATURE);
  let pos = SIGNATURE.length;
  for (const [type, data] of parts) {
    png.writeUInt32BE(data.length, pos);
    png.write(type, pos + 4, "latin1");
    png.set(data, pos + 8);
    png.writeUInt32BE(wasm.crc32(file + pos + 4, 4 + data.length) >>> 0, pos + 8 + data.length);
    pos += 12 + data.length;
  }
  const copy = Buffer.from(png);
  wasm.rewind(scratch);
  return copy;
}

function alloc(wasm: DiffExports, len: number): number {
  const at = wasm.alloc(len);
  if (at === 0) throw new Error("diff.wasm: memory is full");
  return at;
}

function boxesAt(wasm: DiffExports, at: number, count: number): Box[] {
  const cells = new Uint32Array(wasm.memory.buffer, at, count * 4);
  const boxes: Box[] = [];
  for (let i = 0; i < count * 4; i += 4) {
    const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = cells.subarray(i, i + 4);
    boxes.push({ x0, y0, x1, y1 });
  }
  return boxes;
}

/** The ignore areas clipped to the overlap, and their mask copied into wasm memory (0: none). */
function skipMask(wasm: DiffExports, ignore: DiffIgnore, width: number, height: number) {
  const ignored = clipRects([...(ignore.main ?? []), ...(ignore.branch ?? [])], width, height);
  const mask = ignored.length > 0 ? ignoreMask(ignored, width, height) : null;
  if (!mask) return { ignored, skip: 0, count: 0 };
  const skip = alloc(wasm, width * height);
  new Uint8Array(wasm.memory.buffer, skip, width * height).set(mask.mask);
  return { ignored, skip, count: mask.count };
}

/** What `wasmDiff` takes beside the pair: `encode` replaces the overlay's PNG encode. */
type WasmDiffOptions = {
  options?: DiffOptions;
  ignore?: DiffIgnore;
  encode?: ((overlay: Raster) => Buffer) | undefined;
  /** Filled with where the time went, when given (the bench's phase split). */
  phases?: WasmPhases | undefined;
  /**
   * Hash both shots in 64 px tiles and run the pixel loop and the region pass only where the
   * tiles differ (PS-191). On unless `false`: the result is the same, only the time moves, and the
   * off side is the bench's A/B.
   */
  tiles?: boolean | undefined;
  /**
   * Run the tiled pixel loop in bands of this many 64 px tile rows, pausing between them. Unset, the
   * loop is one call. Only `wasmDiffBanded` pauses; the result is the same either way.
   */
  bandTileRows?: number | undefined;
};

/** A run of the diff: it yields where a banded caller may let other work in, and returns the result. */
type Steps<T> = Generator<void, T, void>;

/** The pixel loop and the blob boxes: over the whole overlap, or over the differing tiles. */
function* compare(
  wasm: DiffExports,
  shots: readonly [number, number, number, number, number, number],
  [skip, maxDelta, field, overlay, out]: [number, number, number, number, number],
  {
    gap,
    tiles,
    phases,
    band,
  }: {
    gap: number;
    tiles: boolean | undefined;
    phases: WasmPhases | undefined;
    band: number | undefined;
  },
): Steps<number> {
  const [, aw, ah, , bw, bh] = shots;
  const width = Math.min(aw, bw);
  const height = Math.min(ah, bh);
  if (tiles === false) {
    timed(phases, "pixel_compare", () => wasm.diff(...shots, skip, maxDelta, field, overlay, out));
    return timed(phases, "regions", () => wasm.blob_boxes(field, width, height, gap, out + 8));
  }
  const map = alloc(wasm, wasm.tile_map_len(width, height));
  timed(phases, "tile_hash", () => wasm.tiles(...shots, map));
  if (band === undefined) {
    timed(phases, "pixel_compare", () =>
      wasm.diff_tiled(...shots, skip, maxDelta, field, overlay, out, map),
    );
  } else {
    // The tile rows, from the module's own grid: its map for one row of pixels is one tile row.
    const tileRows = wasm.tile_map_len(width, height) / Math.max(1, wasm.tile_map_len(width, 1));
    // The band at row 0 zeroes the field, the overlay and the counts, so it runs even with no rows.
    for (let ty = 0; ty === 0 || ty < tileRows; ty += band) {
      if (ty > 0) yield;
      timed(phases, "pixel_compare", () =>
        wasm.diff_tiled_rows(...shots, skip, maxDelta, field, overlay, out, map, ty, ty + band),
      );
    }
  }
  yield;
  return timed(phases, "regions", () =>
    wasm.blob_boxes_tiled(field, width, height, gap, map, out + 8),
  );
}

function* run(
  wasm: DiffExports,
  [main, branch]: [Buffer, Buffer],
  { options = {}, ignore = {}, encode, phases, tiles, bandTileRows }: WasmDiffOptions,
): Steps<PixelDiff & { overlay: Buffer }> {
  wasm.reset();
  // The chunk walk and the copies into the module are decode_other.
  const ma = untimed(phases, "decode_other", () => decodeInto(wasm, main, phases));
  yield;
  const br = untimed(phases, "decode_other", () => decodeInto(wasm, branch, phases));
  yield;
  const width = Math.min(ma.width, br.width);
  const height = Math.min(ma.height, br.height);
  const n = width * height;
  const overlayWidth = Math.max(ma.width, br.width);
  const overlayHeight = Math.max(ma.height, br.height);
  const overlayLen = overlayWidth * overlayHeight * 4;
  const overlay = alloc(wasm, overlayLen);
  const field = alloc(wasm, n * 3);
  const { ignored, skip, count: ignoredPixels } = skipMask(wasm, ignore, width, height);
  const out = alloc(wasm, 12);
  const threshold = options.threshold ?? DEFAULT_THRESHOLD;
  const maxDelta = MAX_YIQ_DELTA * threshold * threshold;
  const shots = [ma.at, ma.width, ma.height, br.at, br.width, br.height] as const;
  const gap = options.mergeDistance ?? DEFAULT_MERGE_DISTANCE;
  const loop = { gap, tiles, phases, band: bandTileRows };
  const count = yield* compare(wasm, shots, [skip, maxDelta, field, overlay, out], loop);
  if (count === 0xffffffff) throw new Error("diff.wasm: memory is full");
  // Views only now: a call that grows the memory detaches every view made before it.
  const memory = wasm.memory.buffer;
  const [boxesPtr = 0] = new Uint32Array(memory, out + 8, 1);
  const boxes = boxesAt(wasm, boxesPtr, count);
  const [changedPixels = 0, antialiased = 0] = new Uint32Array(memory, out, 2);
  const a: Raster = { data: new Uint8Array(memory, ma.at, ma.width * ma.height * 4), ...size(ma) };
  const b: Raster = { data: new Uint8Array(memory, br.at, br.width * br.height * 4), ...size(br) };
  const fieldOf: DiffField = {
    width,
    height,
    kind: new Uint8Array(memory, field, n),
    amplitude: new Uint8Array(memory, field + n, n),
    lighter: new Uint8Array(memory, field + 2 * n, n),
  };
  const raster: Raster = {
    data: new Uint8Array(memory, overlay, overlayLen),
    width: overlayWidth,
    height: overlayHeight,
  };
  // Measured before the encode: the moved blocks are cleared from the overlay in place.
  const measured = timed(phases, "regions", () =>
    measure(
      [a, b],
      raster,
      { changedPixels, antialiased, ignoredPixels, ignored, field: fieldOf },
      { options, blobs: () => boxes },
    ),
  );
  if (encode) return withOverlay(measured, encode(raster));
  yield;
  const png = timed(phases, "overlay_encode", () =>
    encodeOverlay(wasm, overlay, overlayWidth, overlayHeight),
  );
  return withOverlay(measured, png);
}

function instantiate(module: WebAssembly.Module): DiffExports {
  let exports: WebAssembly.Instance["exports"];
  try {
    ({ exports } = new WebAssembly.Instance(module));
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    throw new Error(`diff.wasm will not instantiate: ${why}`, { cause: error });
  }
  if (!isDiffExports(exports)) throw new Error("diff.wasm does not export the diff");
  return exports;
}

const size = ({ width, height }: { width: number; height: number }) => ({ width, height });

/** One instance, made on first use and reused: its memory stays at the largest diff's size. */
let wasm: DiffExports | null = null;

/**
 * Decode and diff the pair in `diff.wasm`. Always measures and always draws the overlay; the
 * identical-bytes shortcut is `diffPngs`'s. `encode` replaces the overlay's PNG encode (the bench's
 * `--overlay none` captures the raster instead); left out, it is pngjs's encode, byte for byte.
 * Any error drops the instance, so the next diff starts on a fresh one.
 */
export function wasmDiff(
  pair: [Buffer, Buffer],
  options: WasmDiffOptions = {},
): PixelDiff & { overlay: Buffer } {
  try {
    wasm ??= instantiate(diffModule());
    const steps = run(wasm, pair, options);
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
    }
  } catch (error) {
    wasm = null;
    throw error;
  }
}

/** Instances no banded diff is using. One is taken for a whole diff, so two never share memory. */
const idle: DiffExports[] = [];

/** The pixel loop's band when the caller names none: 8 tile rows, 512 px, ~80 ms of a full change at 1280 wide. */
const BAND_TILE_ROWS = 8;

/**
 * `wasmDiff`, awaiting `pause()` between its steps and between bands of the pixel loop (PS-464), so
 * the thread it runs on can do other work during a long diff. The result is `wasmDiff`'s.
 *
 * Each diff takes an instance of its own for its whole run and gives it back at the end, so diffs
 * that overlap never share a module's memory, and one that is abandoned at a pause (a request the
 * runtime cancelled) keeps its instance until it is collected. Limiting how many run at once is the
 * caller's: each one in flight holds its own memory.
 */
export async function wasmDiffBanded(
  pair: [Buffer, Buffer],
  { pause, ...options }: WasmDiffOptions & { pause: () => Promise<void> },
): Promise<PixelDiff & { overlay: Buffer }> {
  const own = idle.pop() ?? instantiate(diffModule());
  const steps = run(own, pair, { bandTileRows: BAND_TILE_ROWS, ...options });
  // One band per step, with a pause between them until the run is done.
  const drive = async (): Promise<PixelDiff & { overlay: Buffer }> => {
    // An error leaves the instance out of the pool, so the next diff starts on a fresh one.
    const step = steps.next();
    if (step.done) {
      // One idle instance is kept, so its memory (as large as its largest diff) is held once.
      if (idle.length === 0) idle.push(own);
      return step.value;
    }
    await pause();
    return drive();
  };
  return drive();
}
