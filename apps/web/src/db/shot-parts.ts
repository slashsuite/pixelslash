import type { CiUpload } from "#/diff/ci-result";
import type { BlobStore } from "#/storage/blobs";

/* A shot's parts stored beside it, under its stem. Beside `builds.ts`, which is at its line cap. */

/**
 * What a CLI in a `ci` project sent with a shot (ob 1727): per baseline it measured against, the
 * result and its diff mask. Stored unchecked as `CiUpload`; finalise checks the server's pick.
 */
export type CiShot = {
  engineVersion: string;
  /** The shot's size, from its PNG header; null on a shot sent by hash, which takes the held image's. */
  image: { width: number; height: number } | null;
  results: { baselineId: string; status: unknown; diffResult: unknown; mask: ArrayBuffer }[];
};

/** Store each CI mask beside the shot, one per baseline, and return what `ci_results` holds. */
export async function putMasks(
  blobs: BlobStore,
  stem: string,
  ci: CiShot & { image: CiUpload["image"] },
): Promise<CiUpload> {
  const results = await Promise.all(
    ci.results.map(async ({ mask, ...result }) => {
      const diffKey = `${stem}.vs-${result.baselineId}.diff.png`;
      await blobs.put(diffKey, mask, "image/png");
      return { ...result, diffKey };
    }),
  );
  return { engineVersion: ci.engineVersion, image: ci.image, results };
}

/**
 * Store the layout metrics file (PS-294) beside the shot and return its key, or null when the shot
 * came without one: a re-upload without metrics clears the key, and the old blob stays under the
 * build and goes with it.
 */
export async function putMetrics(
  blobs: BlobStore,
  stem: string,
  metrics: ArrayBuffer | null,
): Promise<string | null> {
  if (!metrics) return null;
  const key = `${stem}.metrics.json`;
  await blobs.put(key, metrics, "application/json");
  return key;
}
