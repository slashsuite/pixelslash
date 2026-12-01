import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { inOrder } from "./in-order.ts";

/**
 * What a shot was rendered by. Only shots with equal fingerprints are
 * compared: a new image, browser or font set means a re-baseline, not a wall of diffs.
 */
export type Fingerprint = {
  /** `sha256:…` when the run is given its image digest, `version:…` inside an unpublished image, else `bare`. */
  image: string;
  /** e.g. `chromium 148.0.7778.5`. */
  browser: string;
  /** `sha256:…` over every font file fontconfig can see (path + bytes), or `unknown` without fontconfig. */
  fonts: string;
  /**
   * A native shot's platform, device label and device pixel ratio (PS-293), so a new emulator
   * image, device or scale is a re-baseline. Absent on a web shot: its fingerprint is unchanged.
   */
  platform?: string;
  device?: string;
  scale?: string;
};

/** Every field a fingerprint can carry, in the order they are compared and printed. */
export const FINGERPRINT_KEYS = [
  "image",
  "browser",
  "fonts",
  "platform",
  "device",
  "scale",
] as const;

export const BARE = "bare";

/** The image part of the fingerprint, from the env the pinned image sets. */
export function imageId(env: NodeJS.ProcessEnv): string {
  const digest = env.PIXELSLASH_IMAGE_DIGEST;
  if (digest) return digest;
  const version = env.PIXELSLASH_IMAGE_VERSION;
  return version ? `version:${version}` : BARE;
}

/** Lists the font files fontconfig resolves, one path per line. Swapped in tests. */
export type ListFonts = () => Promise<string[] | undefined>;

export const fcList: ListFonts = () =>
  new Promise((resolve) => {
    const proc = spawn("fc-list", ["--format", "%{file}\\n"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => (out += chunk));
    // No fc-list on PATH is an `error` event (ENOENT), not a throw.
    proc.on("error", () => resolve(undefined));
    proc.on("close", (code) => resolve(code === 0 ? out.split("\n").filter(Boolean) : undefined));
  });

/** Hash the font set: sorted unique paths, each followed by its bytes. */
export async function fontSetHash(listFonts: ListFonts = fcList): Promise<string> {
  const files = await listFonts();
  if (!files) return "unknown";
  const hasher = createHash("sha256");
  await inOrder([...new Set(files)].toSorted(), async (path) => {
    const bytes = await readFile(path).catch(() => undefined);
    if (!bytes) return true;
    hasher.update(`${path}\0`);
    hasher.update(bytes);
    return true;
  });
  return `sha256:${hasher.digest("hex")}`;
}
