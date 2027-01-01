import { readFileSync } from "node:fs";
import { join } from "node:path";
import bun15 from "./fixtures/pngjs-golden-bun15.json" with { type: "json" };

/**
 * What pngjs's `diffPngs` and `measurePngs` returned for each corpus pair before PS-210, from
 * `packages/engine/test/fixtures/pngjs-golden.json`: the whole result hashed (the overlay as its
 * sha256), and the counts and the overlay's sha256 in the clear so a mismatch says what moved.
 * The pairs with a block that moved intact were refreshed when moved regions came in: their red
 * and their counts no longer hold the moved pixels.
 */
type Golden = {
  changedPixels: number;
  antialiased: number;
  regions: number;
  overlay: string;
  diff: string;
  measure: string;
};

function isGolden(v: unknown): v is Golden {
  if (typeof v !== "object" || v === null) return false;
  const numbers = ["changedPixels", "antialiased", "regions"];
  const strings = ["overlay", "diff", "measure"];
  return (
    numbers.every((k) => typeof Reflect.get(v, k) === "number") &&
    strings.every((k) => typeof Reflect.get(v, k) === "string")
  );
}

/** The golden file's answers by pair, each checked to be a whole `Golden`. */
function goldenOf(text: string): Record<string, Golden> {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null)
    throw new Error("the golden file is not an object");
  const pairs: [string, unknown][] = Object.entries(parsed);
  return Object.fromEntries(
    pairs.map(([name, v]): [string, Golden] => {
      if (!isGolden(v)) throw new Error(`the golden file's ${name} is not a whole answer`);
      return [name, v];
    }),
  );
}

/** Every corpus pair's golden answer, which the wasm diff and the banded diff must both give. */
export const golden = goldenOf(
  readFileSync(join(import.meta.dirname, "fixtures/pngjs-golden.json"), "utf8"),
);

// Bun 1.5 changed deflate bytes. Re-encode the verified original RGBA with PNG.sync.write
// under 1.5 and substitute its SHA in the original diff and measure before hashing them.
// Keep counts and corpus membership in one place. Never accept either encoding on mismatch.
if (typeof Bun !== "undefined" && Bun.semver.order(Bun.version, "1.5.0") >= 0) {
  const hashes: Record<string, Pick<Golden, "overlay" | "diff" | "measure">> = bun15;
  for (const [name, answer] of Object.entries(golden)) {
    const entry = hashes[name];
    if (!entry) throw new Error(`missing Bun 1.5 hashes for ${name}`);
    answer.overlay = entry.overlay;
    answer.diff = entry.diff;
    answer.measure = entry.measure;
  }
}
