import { USER_TOKEN, build, fakeApi } from "./remote-support.ts";
import { tmp } from "./support.ts";

type Step = "processing" | "changes" | "passed" | "failed" | "errored";

const COUNTS: Record<Step, Record<string, number>> = {
  processing: { to_review: 0, accepted: 0, rejected: 0 },
  changes: { to_review: 1, accepted: 0, rejected: 0 },
  passed: { to_review: 0, accepted: 1, rejected: 0 },
  failed: { to_review: 0, accepted: 0, rejected: 1 },
  errored: { to_review: 0, accepted: 0, rejected: 0 },
};

export const shot = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  viewport: "1280x720",
  theme: "light",
  group: "changed",
  review_state: "pending",
  skipped_flaky: false,
  ...extra,
});

/** A step, or an `errored` build with that error. */
export type Read = Step | { error: string };

export const ceiling = (left: number) => ({ error: `diff ceiling: ${left} left` });

/** The build read for `id`, as the server would answer it at `read`. */
export const buildAt = (id: string, read: Read, snapshots = [shot("home")]) => {
  const at = read === "errored" ? { error: "diff ceiling" } : read;
  const step = typeof at === "string" ? at : "errored";
  const error = typeof at === "string" ? null : at.error;
  return {
    api_version: 1,
    build: {
      ...build(id),
      status: step,
      error,
      counts: { ...build(id).counts, ...COUNTS[step] },
      snapshots,
    },
  };
};

/**
 * `fakeApi`, with `/api/v1/builds/<id>` walking `steps` one read at a time and staying on the
 * last. A fake clock: `sleep` moves `now` on, so a timeout costs no real time.
 */
export function walk(steps: Read[], id = "b2", snapshots?: ReturnType<typeof shot>[]) {
  const api = fakeApi();
  let reads = 0;
  let clock = 0;
  const sleeps: number[] = [];
  const fetch = (raw: string, init?: RequestInit) => {
    if (new URL(raw).pathname === `/api/v1/builds/${id}` && (init?.method ?? "GET") === "GET") {
      const step = steps[Math.min(reads, steps.length - 1)] ?? "processing";
      api.replies[`/api/v1/builds/${id}`] = buildAt(id, step, snapshots);
      reads += 1;
    }
    return api.fetch(raw, init);
  };
  return {
    api,
    sleeps,
    reads: () => reads,
    deps: async (cwd?: string) => ({
      env: { PIXELSLASH_TOKEN: USER_TOKEN },
      fetch,
      cwd: cwd ?? (await tmp()),
      now: () => clock,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock += ms;
      },
    }),
  };
}
