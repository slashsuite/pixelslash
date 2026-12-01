//! The server diff's hot loops for workerd (PS-204), written from the engine's TypeScript
//! (`packages/engine/src/diff.ts`, `regions.ts`) and pngjs's unfilter, which it must match byte
//! for byte, and pngjs's adaptive filter for the overlay's encode (PS-205). JS keeps everything
//! else: chunk parsing, inflate and deflate (workerd's zlib), the ignore mask, merging boxes, the
//! noise call, shift labels, the floors and the encode's PNG chunks.
//!
//! The module owns one linear memory and a bump allocator over it: `reset` at the start of a diff,
//! `alloc` for each buffer, `mark`/`rewind` for scratch. Nothing is freed one by one; the memory
//! stays at the largest diff's size for the life of the instance.
//!
//! It uses std only for `f64::sqrt` and `f64::floor` (core has no stable float math), which lower
//! to the wasm instructions; nothing allocates through std, and a panic aborts (a trap in JS).

#[cfg(target_arch = "wasm32")]
use std::arch::wasm32::{
    self, i16x8_abs, i16x8_add, i16x8_le, i16x8_shr, i16x8_splat, i16x8_sub, i32x4_add, i32x4_extadd_pairwise_i16x8,
    u8x16_narrow_i16x8, u8x16_sub, u16x8_extend_high_u8x16, u16x8_extend_low_u8x16, u32x4_extract_lane, u32x4_splat,
    v128, v128_and, v128_bitselect,
};
use std::slice;

#[cfg(target_arch = "wasm32")]
unsafe extern "C" {
    static __heap_base: u8;
}

static mut TOP: usize = 0;

#[cfg(target_arch = "wasm32")]
const PAGE: usize = 65536;

#[cfg(target_arch = "wasm32")]
fn heap_base() -> usize {
    &raw const __heap_base as usize
}

/// The bench's native build (PS-212, `engines/wasm/native`): one arena from the host allocator
/// stands in for linear memory, so the bump allocator and its contiguity are the same.
#[cfg(not(target_arch = "wasm32"))]
const ARENA: usize = 1 << 31;

#[cfg(not(target_arch = "wasm32"))]
fn heap_base() -> usize {
    static BASE: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
    *BASE.get_or_init(|| {
        let layout = std::alloc::Layout::from_size_align(ARENA, 16).unwrap();
        // SAFETY: the layout's size is not zero.
        let arena = unsafe { std::alloc::alloc(layout) };
        if arena.is_null() {
            std::alloc::handle_alloc_error(layout);
        }
        arena as usize
    })
}

/// Forget every allocation: the next `alloc` starts at the bottom of the heap again.
#[unsafe(no_mangle)]
pub extern "C" fn reset() {
    // SAFETY: the module runs on one thread (one wasm instance, or the bench's one thread) and
    // never holds a reference to `TOP`, so no access to it can overlap this one.
    unsafe { TOP = heap_base() }
}

#[unsafe(no_mangle)]
pub extern "C" fn mark() -> usize {
    // SAFETY: one thread, no reference held (see `reset`).
    unsafe { TOP }
}

/// Free everything allocated since `mark` returned `to`.
#[unsafe(no_mangle)]
pub extern "C" fn rewind(to: usize) {
    // SAFETY: one thread, no reference held (see `reset`).
    unsafe { TOP = to }
}

/// `len` bytes, 8-aligned, growing the memory when it must; 0 when it cannot grow.
#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> usize {
    // SAFETY: one thread, no reference held (see `reset`).
    let start = (unsafe { TOP }.max(heap_base()) + 7) & !7;
    let Some(end) = start.checked_add(len) else {
        return 0;
    };
    #[cfg(target_arch = "wasm32")]
    {
        let have = wasm32::memory_size(0) * PAGE;
        if end > have {
            let pages = (end - have).div_ceil(PAGE);
            if wasm32::memory_grow(0, pages) == usize::MAX {
                return 0;
            }
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    if end > heap_base() + ARENA {
        return 0;
    }
    // SAFETY: one thread, no reference held (see `reset`).
    unsafe { TOP = end }
    start
}

fn bytes<'a>(ptr: usize, len: usize) -> &'a [u8] {
    // SAFETY: every caller passes a buffer the JS (or the bench) allocated with `alloc` and sized
    // for `len` bytes; the module's memory is never freed, so it lives as long as any `'a`.
    unsafe { slice::from_raw_parts(ptr as *const u8, len) }
}

fn bytes_mut<'a>(ptr: usize, len: usize) -> &'a mut [u8] {
    // SAFETY: as in `bytes`; and no two live slices a call makes overlap, since each buffer is
    // its own `alloc`.
    unsafe { slice::from_raw_parts_mut(ptr as *mut u8, len) }
}

const CRC_TABLE: [u32; 256] = {
    let mut table = [0u32; 256];
    let mut n = 0u32;
    while n < 256 {
        let mut c = n;
        let mut k = 0;
        while k < 8 {
            c = if c & 1 != 0 { 0xedb8_8320 ^ (c >> 1) } else { c >> 1 };
            k += 1;
        }
        table[n as usize] = c;
        n += 1;
    }
    table
};

/// The PNG chunk CRC (ISO 3309) of `len` bytes at `ptr`.
#[unsafe(no_mangle)]
pub extern "C" fn crc32(ptr: usize, len: usize) -> u32 {
    let mut c = !0u32;
    for &b in bytes(ptr, len) {
        c = CRC_TABLE[((c ^ u32::from(b)) & 0xff) as usize] ^ (c >> 8);
    }
    !c
}

/// The low byte of `v`, as a store into a `Uint8Array` keeps it: a sample known to fit in a byte, or
/// a filtered byte pngjs wraps.
#[inline]
fn low_byte(v: u32) -> u8 {
    v.to_le_bytes()[0]
}

// Ported from pngjs (MIT): see NOTICE.
/// pngjs's Paeth predictor: left, then above, then upper-left on ties.
#[expect(clippy::inline_always, reason = "a per-pixel step; the measured speed (bench/PERF.md) depends on it inlining")]
#[inline(always)]
fn paeth(left: u8, above: u8, up_left: u8) -> u8 {
    let (l, a, ul) = (i32::from(left), i32::from(above), i32::from(up_left));
    let p = l + a - ul;
    let p_left = (p - l).abs();
    let p_above = (p - a).abs();
    let p_up_left = (p - ul).abs();
    if p_left <= p_above && p_left <= p_up_left {
        left
    } else if p_above <= p_up_left {
        above
    } else {
        up_left
    }
}

// Ported from pngjs (MIT): see NOTICE.
/// Unfilter an 8-bit, non-interlaced PNG's inflated rows at `src` (`channels` 3 or 4,
/// `(width * channels + 1) * height` bytes) and write them to `dst` as RGBA (RGB gets alpha 255,
/// as pngjs's bitmapper does). 0 on success, 1 on a filter type pngjs refuses, or 2 when memory
/// for RGB's two scratch lines ran out.
#[unsafe(no_mangle)]
pub extern "C" fn unfilter(src: usize, width: u32, height: u32, channels: u32, dst: usize) -> u32 {
    let (w, h) = (width as usize, height as usize);
    match channels {
        4 => unfilter_rgba(bytes(src, (w * 4 + 1) * h), w, h, bytes_mut(dst, w * h * 4)),
        _ => unfilter_rgb(bytes(src, (w * 3 + 1) * h), w, h, bytes_mut(dst, w * h * 4)),
    }
}

/// RGBA: each line straight into `dst`, against the line above it there (PS-212: no second pass).
#[cfg_attr(target_arch = "wasm32", target_feature(enable = "simd128"))]
fn unfilter_rgba(data: &[u8], w: usize, h: usize, out: &mut [u8]) -> u32 {
    let (row, stride) = (w * 4, w * 4 + 1);
    for y in 0..h {
        let line = &data[y * stride..(y + 1) * stride];
        let (done, rest) = out.split_at_mut(y * row);
        let up = if y == 0 { None } else { Some(&done[(y - 1) * row..]) };
        if !unfilter_pixels::<4>(line[0], &line[1..], up, &mut rest[..row]) {
            return 1;
        }
    }
    0
}

/// RGB: each line into one of two scratch lines (it and the line above), then widened to RGBA.
#[cfg_attr(target_arch = "wasm32", target_feature(enable = "simd128"))]
fn unfilter_rgb(data: &[u8], w: usize, h: usize, out: &mut [u8]) -> u32 {
    let (row, stride) = (w * 3, w * 3 + 1);
    let scratch = mark();
    let lines = alloc(row * 2);
    if lines == 0 {
        return 2;
    }
    let lines = bytes_mut(lines, row * 2);
    let mut failed = 0;
    for y in 0..h {
        let line = &data[y * stride..(y + 1) * stride];
        let (first, second) = lines.split_at_mut(row);
        let (cur, above) = if y % 2 == 0 { (first, second) } else { (second, first) };
        if !unfilter_pixels::<3>(line[0], &line[1..], if y == 0 { None } else { Some(above) }, cur) {
            failed = 1;
            break;
        }
        for (to, px) in out[y * w * 4..(y + 1) * w * 4].as_chunks_mut::<4>().0.iter_mut().zip(cur.as_chunks::<3>().0) {
            to.copy_from_slice(&[px[0], px[1], px[2], 255]);
        }
    }
    rewind(scratch);
    failed
}

// Ported from pngjs (MIT): see NOTICE.
/// One line of `B`-byte pixels: `line` (filtered, without its filter byte) unfiltered into `out`,
/// against `up` (None on the first line, where every byte above is 0). Each filter is its own
/// loop with no test inside, a pixel at a time, so the compiler can keep the left pixel in
/// registers and vectorise Up. False on a filter type pngjs refuses.
#[expect(clippy::inline_always, reason = "a per-pixel step; the measured speed (bench/PERF.md) depends on it inlining")]
#[inline(always)]
fn unfilter_pixels<const B: usize>(filter: u8, line: &[u8], up: Option<&[u8]>, out: &mut [u8]) -> bool {
    match (filter, up) {
        (0, _) | (2, None) => out.copy_from_slice(line),
        // Paeth with nothing above picks the left byte, as Sub adds it.
        (1, _) | (4, None) => {
            let mut left = [0u8; B];
            for (to, px) in out.as_chunks_mut::<B>().0.iter_mut().zip(line.as_chunks::<B>().0) {
                for c in 0..B {
                    left[c] = px[c].wrapping_add(left[c]);
                }
                to.copy_from_slice(&left);
            }
        }
        (2, Some(up)) => {
            for ((to, &v), &above) in out.iter_mut().zip(line).zip(up) {
                *to = v.wrapping_add(above);
            }
        }
        (3, _) => {
            let mut left = [0u8; B];
            for (i, (to, px)) in out.as_chunks_mut::<B>().0.iter_mut().zip(line.as_chunks::<B>().0).enumerate() {
                for c in 0..B {
                    let above = up.map_or(0, |up| up[i * B + c]);
                    left[c] = px[c].wrapping_add(left[c].midpoint(above));
                }
                to.copy_from_slice(&left);
            }
        }
        (4, Some(up)) => {
            let (mut left, mut up_left) = ([0u8; B], [0u8; B]);
            for ((to, px), above) in
                out.as_chunks_mut::<B>().0.iter_mut().zip(line.as_chunks::<B>().0).zip(up.as_chunks::<B>().0)
            {
                for c in 0..B {
                    left[c] = px[c].wrapping_add(paeth(left[c], above[c], up_left[c]));
                    up_left[c] = above[c];
                }
                to.copy_from_slice(&left);
            }
        }
        _ => return false,
    }
    true
}

// Ported from pngjs (MIT): see NOTICE.
/// pngjs's Adam7 passes (`interlace.js`): the columns and rows of each 8x8 tile a pass covers.
const PASSES: [(&[usize], &[usize]); 7] = [
    (&[0], &[0]),
    (&[4], &[0]),
    (&[0, 4], &[4]),
    (&[2, 6], &[0, 4]),
    (&[0, 2, 4, 6], &[2, 6]),
    (&[1, 3, 5, 7], &[0, 2, 4, 6]),
    (&[0, 1, 2, 3, 4, 5, 6, 7], &[1, 3, 5, 7]),
];

/// One sub-image of the decode: its size and its Adam7 pass (`None` for a non-interlaced image).
#[derive(Clone, Copy)]
struct Pass {
    width: usize,
    height: usize,
    index: Option<usize>,
}

// Ported from pngjs (MIT): see NOTICE.
/// pngjs's `getImagePasses`: the passes with pixels, in file order; the whole image when not interlaced.
fn passes(width: usize, height: usize, interlace: bool) -> ([Pass; 7], usize) {
    let mut out = [Pass { width: 0, height: 0, index: None }; 7];
    if !interlace {
        out[0] = Pass { width, height, index: None };
        return (out, 1);
    }
    let count = |offsets: &[usize], size: usize| {
        size / 8 * offsets.len() + offsets.iter().take_while(|&&o| o < size % 8).count()
    };
    let mut n = 0;
    for (i, (xs, ys)) in PASSES.iter().enumerate() {
        let (w, h) = (count(xs, width), count(ys, height));
        if w > 0 && h > 0 {
            out[n] = Pass { width: w, height: h, index: Some(i) };
            n += 1;
        }
    }
    (out, n)
}

/// Samples per pixel of a PNG colour type (0 grey, 2 RGB, 3 palette, 4 grey+alpha, 6 RGBA).
fn channels_of(colour: u32) -> usize {
    match colour {
        2 => 3,
        4 => 2,
        6 => 4,
        _ => 1,
    }
}

// Ported from pngjs (MIT): see NOTICE.
/// The bytes of one filtered line, without its filter byte (pngjs's `byteWidth`).
fn line_bytes(width: usize, channels: usize, depth: usize) -> usize {
    (width * channels * depth).div_ceil(8)
}

/// The inflated size of an image: every pass's lines, each with its filter byte. The JS checks the
/// inflate against it before `decode` runs, so `decode` never reads past its input.
#[unsafe(no_mangle)]
pub extern "C" fn inflated_len(width: u32, height: u32, depth: u32, colour: u32, interlace: u32) -> u32 {
    let (list, n) = passes(width as usize, height as usize, interlace != 0);
    let channels = channels_of(colour);
    let len = list[..n].iter().map(|p| (line_bytes(p.width, channels, depth as usize) + 1) * p.height).sum::<usize>();
    u32::try_from(len).unwrap_or(u32::MAX)
}

// Ported from pngjs (MIT): see NOTICE.
/// Unfilter one line in place against the line above (`up`, empty on a pass's first line), with
/// pngjs's `xComparison` as `bpp`. False on a filter type pngjs refuses.
fn unfilter_line(filter: u8, line: &mut [u8], up: &[u8], bpp: usize) -> bool {
    let above = |x: usize| if up.is_empty() { 0 } else { up[x] };
    match filter {
        0 => {}
        1 => {
            for x in bpp..line.len() {
                line[x] = line[x].wrapping_add(line[x - bpp]);
            }
        }
        2 => {
            for (x, v) in line.iter_mut().enumerate() {
                *v = v.wrapping_add(above(x));
            }
        }
        3 => {
            for x in 0..line.len() {
                let left = if x >= bpp { line[x - bpp] } else { 0 };
                line[x] = line[x].wrapping_add(left.midpoint(above(x)));
            }
        }
        4 => {
            for x in 0..line.len() {
                let (left, up_left) = if x >= bpp { (line[x - bpp], above(x - bpp)) } else { (0, 0) };
                line[x] = line[x].wrapping_add(paeth(left, above(x), up_left));
            }
        }
        _ => return false,
    }
    true
}

/// Sample `i` of a line of `depth`-bit samples: big-endian for 16, most significant bits first below 8.
#[expect(clippy::inline_always, reason = "a per-pixel step; the measured speed (bench/PERF.md) depends on it inlining")]
#[inline(always)]
fn sample(line: &[u8], i: usize, depth: usize) -> u32 {
    match depth {
        8 => u32::from(line[i]),
        16 => u32::from(line[i * 2]) << 8 | u32::from(line[i * 2 + 1]),
        _ => {
            let bit = i * depth;
            (u32::from(line[bit / 8]) >> (8 - depth - bit % 8)) & ((1 << depth) - 1)
        }
    }
}

// Ported from pngjs (MIT): see NOTICE.
/// Decode any PNG pngjs reads (PS-210): every bit depth, grey, palette and alpha, tRNS and Adam7,
/// to the same RGBA bytes as `PNG.sync.read`. `src` holds the inflated lines (`inflated_len`
/// bytes), unfiltered in place. `palette` is `entries` RGBA colours with tRNS's alpha applied;
/// `trans_n` is 1 (grey) or 3 (RGB) when a tRNS names a transparent colour (`t0`..`t2`), else 0.
/// Returns 0, or `0x100 | type` for a filter type pngjs refuses, or `0x200 | index` for a palette
/// index past the palette; like pngjs, every line is unfiltered before any pixel is looked up.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments, reason = "an extern \"C\" export: JS passes each argument as a wasm scalar")]
pub extern "C" fn decode(
    src: usize,
    width: u32,
    height: u32,
    depth: u32,
    colour: u32,
    interlace: u32,
    palette: usize,
    entries: u32,
    trans_n: u32,
    t0: u32,
    t1: u32,
    t2: u32,
    dst: usize,
) -> u32 {
    let (w, h, bits) = (width as usize, height as usize, depth);
    let depth = bits as usize;
    let channels = channels_of(colour);
    let bpp = match depth {
        8 => channels,
        16 => channels * 2,
        _ => 1,
    };
    let (list, n) = passes(w, h, interlace != 0);
    let data = bytes_mut(src, inflated_len(width, height, bits, colour, interlace) as usize);
    let mut at = 0;
    for pass in &list[..n] {
        let stride = line_bytes(pass.width, channels, depth) + 1;
        for y in 0..pass.height {
            let (before, rest) = data.split_at_mut(at);
            let up: &[u8] = if y == 0 { &[] } else { &before[at - stride + 1..] };
            let filter = rest[0];
            if !unfilter_line(filter, &mut rest[1..stride], up, bpp) {
                return 0x100 | u32::from(filter);
            }
            at += stride;
        }
    }
    let out = bytes_mut(dst, w * h * 4);
    let max = (1u32 << depth) - 1;
    let scale = |v: u32| if depth == 8 { v } else { (v * 510 + max) / (2 * max) };
    let mut at = 0;
    for pass in &list[..n] {
        let stride = line_bytes(pass.width, channels, depth) + 1;
        for y in 0..pass.height {
            let line = &data[at + 1..at + stride];
            for x in 0..pass.width {
                let (ox, oy) = match pass.index {
                    None => (x, y),
                    Some(i) => {
                        let (xs, ys) = PASSES[i];
                        (x / xs.len() * 8 + xs[x % xs.len()], y / ys.len() * 8 + ys[y % ys.len()])
                    }
                };
                let s = |c: usize| sample(line, x * channels + c, depth);
                let px = &mut out[(oy * w + ox) * 4..(oy * w + ox) * 4 + 4];
                if colour == 3 {
                    // The index, looked up in output order below as pngjs's `dePalette` does.
                    px[0] = low_byte(s(0));
                    continue;
                }
                let raw = match channels {
                    1 => [s(0), s(0), s(0), max],
                    2 => [s(0), s(0), s(0), s(1)],
                    3 => [s(0), s(1), s(2), max],
                    _ => [s(0), s(1), s(2), s(3)],
                };
                let clear =
                    (trans_n == 1 && raw[0] == t0) || (trans_n == 3 && raw[0] == t0 && raw[1] == t1 && raw[2] == t2);
                for c in 0..4 {
                    px[c] = if clear { 0 } else { low_byte(scale(raw[c])) };
                }
            }
            at += stride;
        }
    }
    if colour == 3 {
        let colours = bytes(palette, entries as usize * 4);
        for px in out.as_chunks_mut::<4>().0 {
            let index = px[0];
            if u32::from(index) >= entries {
                return 0x200 | u32::from(index);
            }
            let at = usize::from(index) * 4;
            px.copy_from_slice(&colours[at..at + 4]);
        }
    }
    0
}

/// Bytes per pixel of the RGBA overlay: the left neighbour is 4 bytes back.
#[cfg(target_arch = "wasm32")]
const BPP: usize = 4;

/// The predictor of `filter` (1 Sub, 2 Up, 3 Average, 4 Paeth; 0 None) for one byte.
#[expect(clippy::inline_always, reason = "a per-pixel step; the measured speed (bench/PERF.md) depends on it inlining")]
#[inline(always)]
#[cfg(target_arch = "wasm32")]
fn predict(filter: usize, left: i32, above: i32, up_left: i32) -> i32 {
    match filter {
        0 => 0,
        1 => left,
        2 => above,
        3 => (left + above) >> 1,
        _ => i32::from(paeth(
            low_byte(left.cast_unsigned()),
            low_byte(above.cast_unsigned()),
            low_byte(up_left.cast_unsigned()),
        )),
    }
}

/// The byte at `x` and its left, above and upper-left neighbours (0 off the row's left edge).
#[expect(clippy::inline_always, reason = "a per-pixel step; the measured speed (bench/PERF.md) depends on it inlining")]
#[inline(always)]
#[cfg(target_arch = "wasm32")]
fn neighbours(line: &[u8], up: &[u8], x: usize) -> (i32, i32, i32, i32) {
    let (left, up_left) = if x >= BPP { (i32::from(line[x - BPP]), i32::from(up[x - BPP])) } else { (0, 0) };
    (i32::from(line[x]), left, i32::from(up[x]), up_left)
}

/// Eight bytes at `at`, widened to i16 lanes: `high` picks the upper half of the 16.
#[inline]
#[target_feature(enable = "simd128")]
#[cfg(target_arch = "wasm32")]
fn widen(v: v128, high: bool) -> v128 {
    if high { u16x8_extend_high_u8x16(v) } else { u16x8_extend_low_u8x16(v) }
}

/// `paeth` on eight i16 lanes, with p − left, p − above and p − upper-left written as
/// above − upper-left, left − upper-left and left + above − 2 × upper-left.
#[inline]
#[target_feature(enable = "simd128")]
#[cfg(target_arch = "wasm32")]
fn paeth_v(left: v128, above: v128, up_left: v128) -> v128 {
    let p_left = i16x8_abs(i16x8_sub(above, up_left));
    let p_above = i16x8_abs(i16x8_sub(left, up_left));
    let p_up_left = i16x8_abs(i16x8_sub(i16x8_add(left, above), i16x8_add(up_left, up_left)));
    let pick_left = v128_and(i16x8_le(p_left, p_above), i16x8_le(p_left, p_up_left));
    let above_or_up_left = v128_bitselect(above, up_left, i16x8_le(p_above, p_up_left));
    v128_bitselect(left, above_or_up_left, pick_left)
}

/// 16 bytes from `at` (unaligned); the caller keeps `at + 16` inside the slice it came from.
#[inline]
#[target_feature(enable = "simd128")]
#[cfg(target_arch = "wasm32")]
fn load(bytes: &[u8], at: usize) -> v128 {
    debug_assert!(at + 16 <= bytes.len());
    // SAFETY: the caller keeps `at + 16` inside `bytes`, and the read is unaligned.
    unsafe { bytes.as_ptr().add(at).cast::<v128>().read_unaligned() }
}

// Ported from pngjs (MIT): see NOTICE.
/// The five filters' sums over one row: for each byte, |byte − predictor| unwrapped, as pngjs
/// adds them. `up` is the row above, all zeros for the first. 16 bytes at a time in i16 lanes;
/// the first pixel (no left neighbour) and the tail are added one byte at a time.
#[target_feature(enable = "simd128")]
#[cfg(target_arch = "wasm32")]
fn filter_sums(line: &[u8], up: &[u8]) -> [u64; 5] {
    // Each step adds at most 4 × 255 to a u32 lane, so lanes are flushed to `sums` well before
    // they could wrap.
    const FLUSH: usize = 1 << 20;
    let mut sums = [0u64; 5];
    let add = |sums: &mut [u64; 5], x: usize| {
        let (cur, left, above, up_left) = neighbours(line, up, x);
        for (f, sum) in sums.iter_mut().enumerate() {
            *sum += u64::from((cur - predict(f, left, above, up_left)).unsigned_abs());
        }
    };
    let row = line.len();
    let head = BPP.min(row);
    (0..head).for_each(|x| add(&mut sums, x));
    let mut x = head;
    while x + 16 <= row {
        let mut acc = [u32x4_splat(0); 5];
        let mut steps = 0;
        while x + 16 <= row && steps < FLUSH {
            let (cur, left) = (load(line, x), load(line, x - BPP));
            let (above, up_left) = (load(up, x), load(up, x - BPP));
            for high in [false, true] {
                let (c, l) = (widen(cur, high), widen(left, high));
                let (a, ul) = (widen(above, high), widen(up_left, high));
                let avg = i16x8_shr(i16x8_add(l, a), 1);
                let preds = [i16x8_splat(0), l, a, avg, paeth_v(l, a, ul)];
                for (lane, pred) in acc.iter_mut().zip(preds) {
                    let diff = i16x8_abs(i16x8_sub(c, pred));
                    *lane = i32x4_add(*lane, i32x4_extadd_pairwise_i16x8(diff));
                }
            }
            x += 16;
            steps += 1;
        }
        for (sum, lane) in sums.iter_mut().zip(acc) {
            let total = u64::from(u32x4_extract_lane::<0>(lane))
                + u64::from(u32x4_extract_lane::<1>(lane))
                + u64::from(u32x4_extract_lane::<2>(lane))
                + u64::from(u32x4_extract_lane::<3>(lane));
            *sum += total;
        }
    }
    (x..row).for_each(|x| add(&mut sums, x));
    sums
}

// Ported from pngjs (MIT): see NOTICE.
/// One row filtered with `filter` into `to`, each byte wrapped to u8 as pngjs's Buffer stores it.
#[target_feature(enable = "simd128")]
#[cfg(target_arch = "wasm32")]
fn filter_row(filter: usize, line: &[u8], up: &[u8], to: &mut [u8]) {
    let row = line.len();
    let one = |x: usize, to: &mut [u8]| {
        let (cur, left, above, up_left) = neighbours(line, up, x);
        to[x] = low_byte((cur - predict(filter, left, above, up_left)).cast_unsigned());
    };
    if filter == 0 {
        to.copy_from_slice(line);
        return;
    }
    let head = BPP.min(row);
    (0..head).for_each(|x| one(x, to));
    let mut x = head;
    while x + 16 <= row {
        let (cur, left) = (load(line, x), load(line, x - BPP));
        let (above, up_left) = (load(up, x), load(up, x - BPP));
        let pred = |high: bool| {
            let (l, a, ul) = (widen(left, high), widen(above, high), widen(up_left, high));
            match filter {
                1 => l,
                2 => a,
                3 => i16x8_shr(i16x8_add(l, a), 1),
                _ => paeth_v(l, a, ul),
            }
        };
        let pred = u8x16_narrow_i16x8(pred(false), pred(true));
        // SAFETY: the loop keeps `x + 16` inside the row, and `to` is as long as `line`; the
        // write is unaligned.
        unsafe { to.as_mut_ptr().add(x).cast::<v128>().write_unaligned(u8x16_sub(cur, pred)) };
        x += 16;
    }
    (x..row).for_each(|x| one(x, to));
}

// Ported from pngjs (MIT): see NOTICE.
/// pngjs's adaptive filter for an 8-bit RGBA image (`PNG.sync.write`'s default, PS-205): for each
/// row, the sum of the absolute differences between each byte and its predictor, unwrapped, under
/// None, Sub, Up, Average and Paeth, and the first filter with the smallest sum wins. Writes the
/// filtered rows (`(width * 4 + 1) * height` bytes, each led by its filter type) to `dst`. 0 on
/// success, 1 when memory for the zero row above the first ran out.
///
/// # Panics
///
/// Never on its own: each filtered row holds at least its filter byte.
#[unsafe(no_mangle)]
#[cfg(target_arch = "wasm32")]
pub extern "C" fn filter(src: usize, width: u32, height: u32, dst: usize) -> u32 {
    let (w, h) = (width as usize, height as usize);
    let row = w * 4;
    let scratch = mark();
    let zeros = alloc(row);
    if zeros == 0 {
        return 1;
    }
    let zeros = bytes_mut(zeros, row);
    zeros.fill(0);
    let data = bytes(src, row * h);
    let out = bytes_mut(dst, (row + 1) * h);
    for y in 0..h {
        let line = &data[y * row..(y + 1) * row];
        let up: &[u8] = if y == 0 { zeros } else { &data[(y - 1) * row..y * row] };
        // wasm SIMD: workerd's V8 and Bun both run it, and a runtime without it refuses the module.
        let sums = filter_sums(line, up);
        let mut best = 0u8;
        for f in 1..5u8 {
            if sums[usize::from(f)] < sums[usize::from(best)] {
                best = f;
            }
        }
        let (kind, to) = out[y * (row + 1)..(y + 1) * (row + 1)].split_first_mut().unwrap();
        *kind = best;
        filter_row(usize::from(best), line, up, to);
    }
    rewind(scratch);
    0
}

// Ported from pixelmatch (ISC): see NOTICE.
/// Largest YIQ delta (squared, weighted) between black and white; `MAX_YIQ_DELTA` in diff.ts.
const MAX_YIQ_DELTA: f64 = 35_215.0;
const PIXEL_CHANGED: u8 = 1;
const PIXEL_ANTIALIASED: u8 = 2;

struct Img<'a> {
    d: &'a [u8],
    w: usize,
    h: usize,
}

// Ported from pixelmatch (ISC): see NOTICE.
/// The pixel at `i` blended over white when it is not opaque, as `lumaIq` does.
#[expect(clippy::inline_always, reason = "a per-pixel step; the measured speed (bench/PERF.md) depends on it inlining")]
#[inline(always)]
fn blended(px: &[u8], at: usize) -> (f64, f64, f64) {
    let mut red = f64::from(px[at]);
    let mut green = f64::from(px[at + 1]);
    let mut blue = f64::from(px[at + 2]);
    let alpha = f64::from(px[at + 3]) / 255.0;
    if alpha < 1.0 {
        red = 255.0 + (red - 255.0) * alpha;
        green = 255.0 + (green - 255.0) * alpha;
        blue = 255.0 + (blue - 255.0) * alpha;
    }
    (red, green, blue)
}

// Ported from pixelmatch (ISC): see NOTICE.
#[expect(clippy::inline_always, reason = "a per-pixel step; the measured speed (bench/PERF.md) depends on it inlining")]
#[inline(always)]
fn luma(px: &[u8], at: usize) -> f64 {
    let (red, green, blue) = blended(px, at);
    red * 0.298_895_31 + green * 0.586_622_47 + blue * 0.114_482_23
}

// Ported from pixelmatch (ISC): see NOTICE.
#[expect(clippy::inline_always, reason = "a per-pixel step; the measured speed (bench/PERF.md) depends on it inlining")]
#[inline(always)]
fn luma_iq(px: &[u8], at: usize) -> (f64, f64, f64) {
    let (red, green, blue) = blended(px, at);
    (
        red * 0.298_895_31 + green * 0.586_622_47 + blue * 0.114_482_23,
        red * 0.595_977_99 - green * 0.274_176_1 - blue * 0.321_801_89,
        red * 0.211_470_17 - green * 0.522_617_11 + blue * 0.311_146_94,
    )
}

// Ported from pixelmatch (ISC): see NOTICE.
/// `colourDelta`: signed perceptual distance, negative when `b` is the lighter one.
#[expect(clippy::inline_always, reason = "a per-pixel step; the measured speed (bench/PERF.md) depends on it inlining")]
#[inline(always)]
fn colour_delta(a: &[u8], ia: usize, b: &[u8], ib: usize) -> f64 {
    if a[ia..ia + 4] == b[ib..ib + 4] {
        return 0.0;
    }
    let (ya, iq_a, qa) = luma_iq(a, ia);
    let (yb, iq_b, qb) = luma_iq(b, ib);
    let dy = ya - yb;
    let di = iq_a - iq_b;
    let dq = qa - qb;
    let delta = 0.5053 * dy * dy + 0.299 * di * di + 0.1957 * dq * dq;
    if dy > 0.0 { -delta } else { delta }
}

/// The in-bounds 3x3 window around (x, y): `(y0, y1, x0, x1)`, inclusive.
#[expect(clippy::inline_always, reason = "a per-pixel step; the measured speed (bench/PERF.md) depends on it inlining")]
#[inline(always)]
fn window(img: &Img, x: usize, y: usize) -> (usize, usize, usize, usize) {
    (y.saturating_sub(1), (y + 1).min(img.h - 1), x.saturating_sub(1), (x + 1).min(img.w - 1))
}

// Ported from pixelmatch (ISC): see NOTICE.
/// `hasManySiblings`: more than two of the 8 neighbours have the pixel's exact RGBA. A pixel
/// outside `img` is not flat in it (PS-222): `is_antialiased` asks about the other shot at a
/// neighbour of the overlap's last row or column, and when the shots differ in size that
/// neighbour lies past the smaller one's edge.
fn has_many_siblings(img: &Img, x: usize, y: usize) -> bool {
    if x >= img.w || y >= img.h {
        return false;
    }
    let at = (y * img.w + x) * 4;
    let centre = &img.d[at..at + 4];
    let (y0, y1, x0, x1) = window(img, x, y);
    let mut same = 0;
    for ny in y0..=y1 {
        for nx in x0..=x1 {
            if nx == x && ny == y {
                continue;
            }
            let i = (ny * img.w + nx) * 4;
            if &img.d[i..i + 4] == centre {
                same += 1;
                if same > 2 {
                    return true;
                }
            }
        }
    }
    false
}

// Ported from pixelmatch (ISC): see NOTICE.
/// `isAntialiased`: (x, y) is an anti-aliased edge pixel of `img`.
fn is_antialiased(img: &Img, x: usize, y: usize, other: &Img) -> bool {
    let centre = luma(img.d, (y * img.w + x) * 4);
    let mut equal = 0;
    let (mut min, mut min_x, mut min_y) = (0.0f64, 0, 0);
    let (mut max, mut max_x, mut max_y) = (0.0f64, 0, 0);
    let (y0, y1, x0, x1) = window(img, x, y);
    for ny in y0..=y1 {
        for nx in x0..=x1 {
            if nx == x && ny == y {
                continue;
            }
            let delta = centre - luma(img.d, (ny * img.w + nx) * 4);
            if delta == 0.0 {
                equal += 1;
                if equal > 2 {
                    return false;
                }
            } else if delta < min {
                (min, min_x, min_y) = (delta, nx, ny);
            } else if delta > max {
                (max, max_x, max_y) = (delta, nx, ny);
            }
        }
    }
    if min == 0.0 || max == 0.0 {
        return false;
    }
    let flat_both = |ex, ey| has_many_siblings(img, ex, ey) && has_many_siblings(other, ex, ey);
    flat_both(min_x, min_y) || flat_both(max_x, max_y)
}

/// `Math.round` for the non-negative values the amplitude takes: halves round up.
#[expect(clippy::inline_always, reason = "a per-pixel step; the measured speed (bench/PERF.md) depends on it inlining")]
#[inline(always)]
fn js_round(v: f64) -> f64 {
    let r = v.floor();
    if v - r >= 0.5 { r + 1.0 } else { r }
}

/// One pixel loop over the overlap: the two shots, the field and overlay it writes, and its counts.
struct Compare<'a> {
    a: Img<'a>,
    b: Img<'a>,
    ow: usize,
    kind: &'a mut [u8],
    amplitude: &'a mut [u8],
    lighter: &'a mut [u8],
    paint: &'a mut [u8],
    paint_w: usize,
    skip: Option<&'a [u8]>,
    max_delta: f64,
    changed: u32,
    antialiased: u32,
}

impl Compare<'_> {
    /// The loop's state for `diff`'s arguments, with the field and the overlay zeroed.
    #[allow(clippy::too_many_arguments, reason = "takes the extern diff exports' arguments unchanged")]
    fn new(
        a: usize,
        aw: u32,
        ah: u32,
        b: usize,
        bw: u32,
        bh: u32,
        skip: usize,
        max_delta: f64,
        field: usize,
        overlay: usize,
    ) -> Self {
        Self::open(a, aw, ah, b, bw, bh, skip, max_delta, field, overlay, true)
    }

    /// `new`, zeroing the field and the overlay only when `zero` is set: a later band of
    /// `diff_tiled_rows` keeps what the bands before it wrote.
    #[allow(clippy::too_many_arguments, reason = "takes the extern diff exports' arguments unchanged")]
    fn open(
        a: usize,
        aw: u32,
        ah: u32,
        b: usize,
        bw: u32,
        bh: u32,
        skip: usize,
        max_delta: f64,
        field: usize,
        overlay: usize,
        zero: bool,
    ) -> Self {
        let a = Img { d: bytes(a, aw as usize * ah as usize * 4), w: aw as usize, h: ah as usize };
        let b = Img { d: bytes(b, bw as usize * bh as usize * 4), w: bw as usize, h: bh as usize };
        let (ow, oh) = (a.w.min(b.w), a.h.min(b.h));
        let n = ow * oh;
        let fields = bytes_mut(field, n * 3);
        if zero {
            fields.fill(0);
        }
        let (kind, rest) = fields.split_at_mut(n);
        let (amplitude, lighter) = rest.split_at_mut(n);
        let paint_w = a.w.max(b.w);
        let paint = bytes_mut(overlay, paint_w * a.h.max(b.h) * 4);
        if zero {
            paint.fill(0);
        }
        let skip = if skip == 0 { None } else { Some(bytes(skip, n)) };
        Compare { a, b, ow, kind, amplitude, lighter, paint, paint_w, skip, max_delta, changed: 0, antialiased: 0 }
    }

    /// The pixel loop over columns `x0..x1` of rows `y0..y1`, row by row.
    #[expect(
        clippy::inline_always,
        reason = "a per-pixel step; the measured speed (bench/PERF.md) depends on it inlining"
    )]
    #[inline(always)]
    fn rect(&mut self, x0: usize, y0: usize, x1: usize, y1: usize) {
        let (a, b, ow) = (&self.a, &self.b, self.ow);
        for y in y0..y1 {
            for x in x0..x1 {
                let at = y * ow + x;
                if let Some(s) = self.skip
                    && s[at] != 0
                {
                    continue;
                }
                let delta = colour_delta(a.d, (y * a.w + x) * 4, b.d, (y * b.w + x) * 4);
                let size = if delta < 0.0 { -delta } else { delta };
                if size <= self.max_delta {
                    continue;
                }
                if is_antialiased(a, x, y, b) || is_antialiased(b, x, y, a) {
                    self.kind[at] = PIXEL_ANTIALIASED;
                    self.antialiased += 1;
                    continue;
                }
                self.kind[at] = PIXEL_CHANGED;
                let level = js_round((size / MAX_YIQ_DELTA).sqrt() * 255.0);
                #[expect(
                    clippy::cast_possible_truncation,
                    clippy::cast_sign_loss,
                    reason = "level is a whole number from 0 up, and `as` saturates past 255 as the test above does"
                )]
                let amplitude = if level > 255.0 { 255 } else { level as u8 };
                self.amplitude[at] = amplitude;
                self.lighter[at] = u8::from(delta < 0.0);
                self.changed += 1;
                let p = (y * self.paint_w + x) * 4;
                self.paint[p..p + 4].copy_from_slice(&[255, 0, 255, 255]);
            }
        }
    }

    fn finish(&self, out: usize) {
        // SAFETY: `out` is the caller's 8-byte, 8-aligned `alloc` for the two counts.
        let out = unsafe { slice::from_raw_parts_mut(out as *mut u32, 2) };
        out[0] = self.changed;
        out[1] = self.antialiased;
    }

    /// `finish`, adding this band's counts to the ones already at `out`.
    fn add_to(&self, out: usize) {
        // SAFETY: as in `finish`.
        let out = unsafe { slice::from_raw_parts_mut(out as *mut u32, 2) };
        out[0] += self.changed;
        out[1] += self.antialiased;
    }
}

/// The pixel loop of `diffOverlap`. `a` and `b` are RGBA; the overlap is their smaller width and
/// height. `skip` (overlap-sized, or 0 for none) marks ignored pixels. Writes the field
/// (`kind`, `amplitude`, `lighter`, overlap-sized, zeroed here) and paints the changed pixels
/// magenta on `overlay` (the larger size, zeroed here). `out` gets [changed, antialiased].
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments, reason = "an extern \"C\" export: JS passes each argument as a wasm scalar")]
pub extern "C" fn diff(
    a: usize,
    aw: u32,
    ah: u32,
    b: usize,
    bw: u32,
    bh: u32,
    skip: usize,
    max_delta: f64,
    field: usize,
    overlay: usize,
    out: usize,
) {
    let mut pass = Compare::new(a, aw, ah, b, bw, bh, skip, max_delta, field, overlay);
    let (ow, oh) = (pass.ow, pass.a.h.min(pass.b.h));
    pass.rect(0, 0, ow, oh);
    pass.finish(out);
}

/// The tile side, in pixels (PS-191): the overlap is cut into `TILE` x `TILE` tiles, the last
/// column and row of tiles clipped to it.
const TILE: usize = 64;

/// The tiles across and down a `w` x `h` overlap.
fn tile_grid(w: usize, h: usize) -> (usize, usize) {
    (w.div_ceil(TILE), h.div_ceil(TILE))
}

/// The bytes `tiles` marks at `map` for a `w` x `h` overlap: one per tile, so the caller sizes the
/// map from the module's `TILE` and not a copy of it.
#[unsafe(no_mangle)]
pub extern "C" fn tile_map_len(w: u32, h: u32) -> u32 {
    let (tw, th) = tile_grid(w as usize, h as usize);
    u32::try_from(tw * th).unwrap_or(u32::MAX)
}

const SEED: u64 = 0x9e37_79b9_7f4a_7c15;

/// One step of the tile hash. For a fixed `h` it is a bijection of `w` (xor, multiply by an odd
/// constant, rotate), and for a fixed `w` a bijection of `h`, so two inputs that differ in exactly
/// one word always hash apart.
#[expect(clippy::inline_always, reason = "a per-pixel step; the measured speed (bench/PERF.md) depends on it inlining")]
#[inline(always)]
fn mix(h: u64, w: u64) -> u64 {
    (h ^ w).wrapping_mul(SEED).rotate_left(31)
}

#[expect(clippy::inline_always, reason = "a per-pixel step; the measured speed (bench/PERF.md) depends on it inlining")]
#[inline(always)]
fn word(bytes: &[u8], at: usize) -> u64 {
    let mut w = [0u8; 8];
    w.copy_from_slice(&bytes[at..at + 8]);
    u64::from_le_bytes(w)
}

/// A 64-bit hash of the RGBA in columns `x0..x1` of rows `y0..y1` of `img`: four lanes over the
/// row's 8-byte words, so the multiplies overlap, then the lanes folded together. Not a
/// cryptographic hash. One differing word in a tile always changes it (each step is a bijection);
/// more than one collides with odds near 2^-64 for ordinary pixels, and an adversary who chooses
/// both shots could build a collision, which would hide that tile's change.
fn tile_hash(img: &Img, x0: usize, y0: usize, x1: usize, y1: usize) -> u64 {
    let mut lanes = [SEED, SEED.rotate_left(16), SEED.rotate_left(32), SEED.rotate_left(48)];
    for y in y0..y1 {
        let row = &img.d[(y * img.w + x0) * 4..(y * img.w + x1) * 4];
        let (chunks, rest) = row.as_chunks::<32>();
        for c in chunks {
            lanes[0] = mix(lanes[0], word(c, 0));
            lanes[1] = mix(lanes[1], word(c, 8));
            lanes[2] = mix(lanes[2], word(c, 16));
            lanes[3] = mix(lanes[3], word(c, 24));
        }
        let (words, tail) = rest.as_chunks::<8>();
        for (lane, w) in words.iter().enumerate() {
            lanes[lane] = mix(lanes[lane], word(w, 0));
        }
        // A row is a whole number of pixels, so what is left is one pixel or nothing.
        if !tail.is_empty() {
            let mut w = [0u8; 8];
            w[..tail.len()].copy_from_slice(tail);
            lanes[3] = mix(lanes[3], u64::from_le_bytes(w));
        }
    }
    lanes.iter().fold(SEED, |h, &lane| mix(h, lane))
}

/// Hash both shots in tiles of their overlap and mark the tiles whose hashes differ: one byte per
/// tile at `map`, row-major (see `tile_grid`), 1 for a differing tile. Returns how many differ.
/// Each shot is hashed on its own, from its decoded pixels.
#[unsafe(no_mangle)]
pub extern "C" fn tiles(a: usize, aw: u32, ah: u32, b: usize, bw: u32, bh: u32, map: usize) -> u32 {
    let a = Img { d: bytes(a, aw as usize * ah as usize * 4), w: aw as usize, h: ah as usize };
    let b = Img { d: bytes(b, bw as usize * bh as usize * 4), w: bw as usize, h: bh as usize };
    let (ow, oh) = (a.w.min(b.w), a.h.min(b.h));
    let (tw, th) = tile_grid(ow, oh);
    let map = bytes_mut(map, tw * th);
    let mut dirty = 0;
    for ty in 0..th {
        let (y0, y1) = (ty * TILE, (ty * TILE + TILE).min(oh));
        for tx in 0..tw {
            let (x0, x1) = (tx * TILE, (tx * TILE + TILE).min(ow));
            let differs = tile_hash(&a, x0, y0, x1, y1) != tile_hash(&b, x0, y0, x1, y1);
            map[ty * tw + tx] = u8::from(differs);
            dirty += u32::from(differs);
        }
    }
    dirty
}

/// `diff`, with the pixel loop run only over the tiles `map` marks (from `tiles`). The result is
/// `diff`'s: a pixel in a tile whose bytes match in both shots has a colour delta of 0, so `diff`
/// would leave it unmarked too, and the anti-alias test of a pixel in a marked tile still reads
/// its neighbours from the whole shots.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments, reason = "an extern \"C\" export: JS passes each argument as a wasm scalar")]
pub extern "C" fn diff_tiled(
    a: usize,
    aw: u32,
    ah: u32,
    b: usize,
    bw: u32,
    bh: u32,
    skip: usize,
    max_delta: f64,
    field: usize,
    overlay: usize,
    out: usize,
    map: usize,
) {
    let mut pass = Compare::new(a, aw, ah, b, bw, bh, skip, max_delta, field, overlay);
    let (ow, oh) = (pass.ow, pass.a.h.min(pass.b.h));
    let (tw, th) = tile_grid(ow, oh);
    let map = bytes(map, tw * th);
    for ty in 0..th {
        for tx in 0..tw {
            if map[ty * tw + tx] != 0 {
                let (x0, y0) = (tx * TILE, ty * TILE);
                pass.rect(x0, y0, (x0 + TILE).min(ow), (y0 + TILE).min(oh));
            }
        }
    }
    pass.finish(out);
}

/// `diff_tiled` over the tile rows `ty0..ty1` only (PS-464), so a caller can stop between bands and
/// let other work run. The band that starts at tile row 0 zeroes the field, the overlay and the
/// counts; every later band adds to them. Run over every tile row, in bands in order, the result is
/// `diff_tiled`'s, field, overlay and counts: each pixel's test reads only the two whole shots, never
/// another pixel's result, so where the loop stops between rows changes nothing.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments, reason = "an extern \"C\" export: JS passes each argument as a wasm scalar")]
pub extern "C" fn diff_tiled_rows(
    a: usize,
    aw: u32,
    ah: u32,
    b: usize,
    bw: u32,
    bh: u32,
    skip: usize,
    max_delta: f64,
    field: usize,
    overlay: usize,
    out: usize,
    map: usize,
    ty0: u32,
    ty1: u32,
) {
    let first = ty0 == 0;
    let mut pass = Compare::open(a, aw, ah, b, bw, bh, skip, max_delta, field, overlay, first);
    let (ow, oh) = (pass.ow, pass.a.h.min(pass.b.h));
    let (tw, th) = tile_grid(ow, oh);
    let map = bytes(map, tw * th);
    for ty in (ty0 as usize)..(ty1 as usize).min(th) {
        for tx in 0..tw {
            if map[ty * tw + tx] != 0 {
                let (x0, y0) = (tx * TILE, ty * TILE);
                pass.rect(x0, y0, (x0 + TILE).min(ow), (y0 + TILE).min(oh));
            }
        }
    }
    if first {
        pass.finish(out);
    } else {
        pass.add_to(out);
    }
}

/// `blobBoxes(field, dilatedChanged(field, gap))`: the changed pixels of `kind` (`w` x `h`)
/// dilated by `gap` in x then y, and for each 8-connected blob in index order of its first cell,
/// the box of its changed pixels as [x0, y0, x1, y1]. Writes the boxes' address to `out` and
/// returns how many there are, or `u32::MAX` when memory ran out.
#[unsafe(no_mangle)]
pub extern "C" fn blob_boxes(kind: usize, w: u32, h: u32, gap: f64, out: usize) -> u32 {
    let h = h as usize;
    banded_boxes(bytes(kind, w as usize * h), w as usize, &[(0, h)], gap, out)
}

/// `blob_boxes` over the rows the tiles in `map` (from `tiles`) can reach: each row of tiles with a
/// marked tile, widened by the rows `gap` dilates across, bands that touch or overlap joined. The
/// result is `blob_boxes`'s. A changed pixel lies in a marked tile, so every blob cell lies in a
/// band; bands are at least a row apart, so no blob crosses from one to the next; and the bands go
/// top down, so the boxes keep their order. A `gap` that reaches every row (infinite, or the height
/// or more) is one band of the whole field.
#[unsafe(no_mangle)]
pub extern "C" fn blob_boxes_tiled(kind: usize, w: u32, h: u32, gap: f64, map: usize, out: usize) -> u32 {
    let (w, h) = (w as usize, h as usize);
    let kind = bytes(kind, w * h);
    if gap >= coordinate(h) {
        return banded_boxes(kind, w, &[(0, h)], gap, out);
    }
    // NaN and a negative gap dilate nothing, so they reach no further rows.
    #[expect(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "gap is from 0 up and under the height here, so its floor is a row count"
    )]
    let reach = if gap >= 0.0 { gap.floor() as usize } else { 0 };
    let (tw, th) = tile_grid(w, h);
    let map = bytes(map, tw * th);
    let at = alloc(th * 2 * size_of::<usize>());
    if at == 0 {
        return u32::MAX;
    }
    // SAFETY: `at` is a fresh 8-aligned `alloc` of `th` pairs of usize.
    let spans = unsafe { slice::from_raw_parts_mut(at as *mut (usize, usize), th) };
    let mut bands = 0;
    for ty in 0..th {
        if map[ty * tw..(ty + 1) * tw].iter().all(|&m| m == 0) {
            continue;
        }
        let start = (ty * TILE).saturating_sub(reach);
        let end = ((ty + 1) * TILE + reach).min(h);
        if bands > 0 && start <= spans[bands - 1].1 {
            spans[bands - 1].1 = end;
        } else {
            spans[bands] = (start, end);
            bands += 1;
        }
    }
    banded_boxes(kind, w, &spans[..bands], gap, out)
}

/// The blob boxes of each band of rows `start..end` of `kind` (`w` wide) on its own, in band
/// order, as one run of boxes. The scratch is sized once, for the tallest band, so the boxes
/// that follow it are contiguous.
fn banded_boxes(kind: &[u8], w: usize, bands: &[(usize, usize)], gap: f64, out: usize) -> u32 {
    let rows = bands.iter().map(|&(start, end)| end - start).max().unwrap_or(0);
    let n = w * rows;
    let (first, second, lasts, stack) = (alloc(n), alloc(n), alloc(w * 8), alloc(n * size_of::<usize>()));
    if first == 0 || second == 0 || lasts == 0 || stack == 0 {
        return u32::MAX;
    }
    let scratch = Scratch { first, second, lasts, stack };
    let boxes = mark().next_multiple_of(8);
    let mut count = 0u32;
    for &(start, end) in bands {
        match band_boxes(&kind[start * w..end * w], w, end - start, start, gap, &scratch) {
            Some(found) => count += found,
            None => return u32::MAX,
        }
    }
    // SAFETY: `out` is the caller's usize-aligned `alloc` for the boxes' address.
    unsafe { *(out as *mut usize) = boxes };
    count
}

/// `banded_boxes`'s scratch: two byte planes and a stack for the tallest band, and one f64 a column.
struct Scratch {
    first: usize,
    second: usize,
    lasts: usize,
    stack: usize,
}

/// The blob boxes of `kind` (`w` x `h`, the rows from `top` down), allocated one after another,
/// with `top` added to their y. None when memory ran out.
fn band_boxes(kind: &[u8], w: usize, h: usize, top: usize, gap: f64, scratch: &Scratch) -> Option<u32> {
    let n = w * h;
    let changed = bytes_mut(scratch.first, n);
    for (cell, &k) in changed.iter_mut().zip(&kind[..n]) {
        *cell = u8::from(k == PIXEL_CHANGED);
    }
    let wide = bytes_mut(scratch.second, n);
    dilate_rows(changed, wide, w, h, gap);
    let blob = bytes_mut(scratch.first, n);
    // SAFETY: `lasts` is the scratch's 8-aligned `alloc` of one f64 a column.
    let lasts = unsafe { slice::from_raw_parts_mut(scratch.lasts as *mut f64, w) };
    dilate_columns(wide, blob, lasts, w, h, gap);
    let seen = bytes_mut(scratch.second, n);
    // SAFETY: `stack` is the scratch's 8-aligned `alloc` of one usize a cell.
    let stack = unsafe { slice::from_raw_parts_mut(scratch.stack as *mut usize, n) };
    flood_boxes(kind, blob, seen, stack, w, h, top)
}

/// A pixel coordinate or size as the f64 the TS diff compares it in. Each comes from a u32, so f64
/// holds it exactly (and on wasm32 the conversion cannot fail).
#[inline]
fn coordinate(v: usize) -> f64 {
    f64::from(u32::try_from(v).unwrap_or(u32::MAX))
}

/// x: `src` dilated by `gap` into `dst`, each row on its own, forward then backward, as
/// `dilateAxis` does.
fn dilate_rows(src: &[u8], dst: &mut [u8], w: usize, h: usize, gap: f64) {
    dst.fill(0);
    for row in 0..h {
        let from = &src[row * w..(row + 1) * w];
        let to = &mut dst[row * w..(row + 1) * w];
        let mut last = f64::NEG_INFINITY;
        for col in 0..w {
            if from[col] != 0 {
                last = coordinate(col);
            }
            if coordinate(col) - last <= gap {
                to[col] = 1;
            }
        }
        last = f64::INFINITY;
        for col in (0..w).rev() {
            if from[col] != 0 {
                last = coordinate(col);
            }
            if last - coordinate(col) <= gap {
                to[col] = 1;
            }
        }
    }
}

/// y: `wide` dilated by `gap` into `blob`, every column at once, a row at a time, which is the
/// same per-column scan in cache order. `lasts` is one f64 a column of scratch.
fn dilate_columns(wide: &[u8], blob: &mut [u8], lasts: &mut [f64], w: usize, h: usize, gap: f64) {
    blob.fill(0);
    lasts.fill(f64::NEG_INFINITY);
    for row in 0..h {
        for col in 0..w {
            if wide[row * w + col] != 0 {
                lasts[col] = coordinate(row);
            }
            if coordinate(row) - lasts[col] <= gap {
                blob[row * w + col] = 1;
            }
        }
    }
    lasts.fill(f64::INFINITY);
    for row in (0..h).rev() {
        for col in 0..w {
            if wide[row * w + col] != 0 {
                lasts[col] = coordinate(row);
            }
            if lasts[col] - coordinate(row) <= gap {
                blob[row * w + col] = 1;
            }
        }
    }
}

/// Flood each blob of `blob` and allocate the box of its changed pixels in `kind`, with `top`
/// added to its y; a box is the bounds of a set, so the visiting order does not change it. `seen`
/// and `stack` are scratch, one cell each. None when memory ran out.
fn flood_boxes(
    kind: &[u8],
    blob: &[u8],
    seen: &mut [u8],
    stack: &mut [usize],
    w: usize,
    h: usize,
    top: usize,
) -> Option<u32> {
    seen.fill(0);
    let mut count = 0u32;
    for start in 0..w * h {
        if blob[start] == 0 || seen[start] != 0 {
            continue;
        }
        seen[start] = 1;
        stack[0] = start;
        let mut depth = 1;
        let mut bounds: Option<[usize; 4]> = None;
        while depth > 0 {
            depth -= 1;
            let at = stack[depth];
            let (col, row) = (at % w, at / w);
            if kind[at] == PIXEL_CHANGED {
                bounds = Some(match bounds {
                    Some([left, upper, right, lower]) => {
                        [left.min(col), upper.min(row), right.max(col), lower.max(row)]
                    }
                    None => [col, row, col, row],
                });
            }
            for next_row in row.saturating_sub(1)..=(row + 1).min(h - 1) {
                for next_col in col.saturating_sub(1)..=(col + 1).min(w - 1) {
                    let next = next_row * w + next_col;
                    if blob[next] == 0 || seen[next] != 0 {
                        continue;
                    }
                    seen[next] = 1;
                    stack[depth] = next;
                    depth += 1;
                }
            }
        }
        if let Some([left, upper, right, lower]) = bounds {
            let at = alloc(16);
            if at == 0 {
                return None;
            }
            // SAFETY: `at` is a fresh 8-aligned `alloc` of 16 bytes, four u32.
            let cell = unsafe { slice::from_raw_parts_mut(at as *mut u32, 4) };
            // The field is at most u32::MAX on a side, so every coordinate fits.
            let fit = |v: usize| u32::try_from(v).unwrap_or(u32::MAX);
            cell.copy_from_slice(&[fit(left), fit(top + upper), fit(right), fit(top + lower)]);
            count += 1;
        }
    }
    Some(count)
}
