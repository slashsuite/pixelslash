import { readFileSync } from "node:fs";
import { join } from "node:path";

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
