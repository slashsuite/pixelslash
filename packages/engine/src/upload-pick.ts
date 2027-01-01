import { fetchBaselines } from "./baselines-client.ts";
import type { SnapshotEntry } from "./snapshot.ts";
import { settleUnchanged } from "./upload-batch.ts";
import type { Client } from "./upload-client.ts";
import { hashShots } from "./upload-known.ts";
import type { OpenBuild } from "./upload.ts";

/**
 * The shots the server settles by their hashes, and for the ones left, the baselines it picks. A
 * server that names no `diffLocation` has no baselines endpoint and diffs every build itself.
 */
export async function pickShots(
  client: Client,
  { id, diffLocation, settlesUnchanged }: OpenBuild,
  shots: { dir: string; entries: SnapshotEntry[] },
  onSettled: (count: number) => void,
) {
  const hashed = await hashShots(shots.dir, shots.entries);
  const settled = settlesUnchanged
    ? await settleUnchanged(client, id, hashed, onSettled)
    : new Set<SnapshotEntry>();
  const left = hashed.filter(({ e }) => !settled.has(e));
  if (!diffLocation || left.length === 0)
    return { settled, left, picks: [], settles: false, ci: diffLocation === "ci" };
  const reply = await fetchBaselines(
    client,
    { path: `/api/v1/builds/${id}/baselines` },
    left.map(({ e }) => e),
  );
  // Where the project diffs is read again here: it can have changed since the open.
  const { picks, settlesSameBytes: settles } = reply;
  return { settled, left, picks, settles, ci: reply.diffLocation === "ci" };
}
