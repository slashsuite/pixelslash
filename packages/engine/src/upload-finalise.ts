import { UploadError } from "./errors.ts";
import { FINALISE_BUDGET_MS, FINALISE_POLL_DELAYS_MS } from "./finalize-timing.ts";
import type { Timings } from "./timings.ts";
import { type Client, type Obj, isObj, send } from "./upload-client.ts";

/** How many finalises in a row may measure nothing before the CLI gives up on the build. */
const FINALISE_STALLS = 3;

type Finalising = {
  /** The shots the build holds, the finalise's `snapshots`. */
  count: number;
  timings: Timings | undefined;
  /** How long one finalise request waits for its answer. */
  timeoutMs: number;
};

/** Where the finalise loop stands between replies. */
type Loop = {
  /** The fewest shots still to measure so far. */
  left: number;
  /** The replies in a row that did not lower `left`. */
  stalls: number;
  /** The replies in a row that met a run still going. */
  polls: number;
};

/**
 * Finalise, and again until the server's measuring ends. The server diffs in the request, so the
 * reply is the outcome, except in two cases where a finalise sent again moves the build on:
 *
 * - `processing`: a run is still measuring the build. That is an earlier finalise's run, whose
 *   request this CLI gave up on after `FINALIZE_TIMEOUT_MS` (or whose answer was lost). The CLI
 *   waits and asks again until the run ends and the reply carries its outcome. The request timeout
 *   sits well inside the server's `STALE_PROCESSING_MS`, so the first ask comes while the claim is
 *   fresh: a CI project's build is then never errored as "died" by its own CLI's retry.
 * - `errored` with shots left (ob 1645): the run ran out of budget. The server resumes, measuring
 *   only what is not yet measured, so this is the CLI doing what a person would otherwise click. A
 *   slow shot can use a whole run's budget and measure nothing (one shot took 11 s on a wide
 *   change), so a count that does not fall is not the end: the CLI gives up after FINALISE_STALLS
 *   such replies in a row. An errored reply with no count left is failing for another reason and
 *   is not tried again.
 *
 * Both stop once `FINALISE_BUDGET_MS` has passed since the first finalise, and so does the retry of
 * a finalise that got no answer.
 */
export async function finalise(client: Client, id: string, f: Finalising): Promise<unknown> {
  const now = client.now ?? Date.now;
  const started = now();
  const overBudget = () => now() - started >= FINALISE_BUDGET_MS;
  const tryFinalise = async (loop: Loop): Promise<unknown> => {
    const reply = await send(client, {
      step: "finalize",
      method: "POST",
      path: `/api/v1/builds/${id}/finalize`,
      body: JSON.stringify({ snapshots: f.count, ...(f.timings ? { timings: f.timings } : {}) }),
      timeoutMs: f.timeoutMs,
      deadline: started + FINALISE_BUDGET_MS,
    });
    if (!isObj(reply) || overBudget()) return reply;
    const next =
      reply.status === "processing"
        ? await stillMeasuring(client, id, loop)
        : resumable(client, reply, f.count, loop);
    // The wait before the next finalise may have used up the budget: then this reply is the last.
    return next && !overBudget() ? tryFinalise(next) : reply;
  };
  return tryFinalise({ left: Infinity, stalls: 0, polls: 0 });
}

/** A run is still measuring: wait, longer each time up to the last delay, then ask again. */
async function stillMeasuring(client: Client, id: string, loop: Loop): Promise<Loop> {
  const last = FINALISE_POLL_DELAYS_MS.length - 1;
  const wait = FINALISE_POLL_DELAYS_MS[Math.min(loop.polls, last)] ?? 0;
  client.warn(
    `upload: build ${id} is still being measured on the server; asking again in ${wait / 1000} s`,
  );
  await client.sleep(wait);
  return { ...loop, polls: loop.polls + 1 };
}

/** An errored run with shots left resumes, unless the count has stalled; else the reply stands. */
function resumable(client: Client, reply: Obj, count: number, loop: Loop): Loop | undefined {
  if (reply.status !== "errored") return undefined;
  const { unmeasured } = reply;
  if (typeof unmeasured !== "number" || unmeasured <= 0) return undefined;
  const stalls = unmeasured < loop.left ? 0 : loop.stalls + 1;
  if (stalls >= FINALISE_STALLS) return undefined;
  client.warn(`upload: ${unmeasured} of ${count} shots still to measure on the server; continuing`);
  return { left: Math.min(loop.left, unmeasured), stalls, polls: 0 };
}

/**
 * The outcome `finalise` ended on. `processing` means the server was still measuring when the
 * finalise budget ran out: nothing has a verdict yet. `errored` is a failed upload (PS-228):
 * `finalise` has already given up on it, so the server could not measure the build and a CI step
 * that read exit 0 would pass a build nobody diffed. The reason is the server's; the build page,
 * when the server names it, goes on the same line so the last line of stderr stays the
 * `UPLOAD FAILED:` one.
 */
export function checkOutcome(id: string, done: unknown): void {
  if (!isObj(done)) return;
  if (done.status === "processing")
    throw new UploadError(
      `upload failed: finalize: build ${id} was still being measured on the server after ${FINALISE_BUDGET_MS / 60_000} minutes`,
    );
  if (done.status === "errored") {
    const page = typeof done.web_url === "string" && done.web_url ? ` (${done.web_url})` : "";
    throw new UploadError(
      `upload failed: build ${id} errored on the server: ${String(done.error)}${page}`,
    );
  }
}
