/**
 * How long the upload waits on the server's measuring, kept beside the server's own bound
 * (`STALE_PROCESSING_MS` in the web app, five minutes) and pinned against it by a test there.
 *
 * The server diffs inside the finalise request, and a run claims the build for that bound: a
 * finalise that arrives after it finds the claim dead and, on a CI project, errors the build. So
 * the client gives up on one finalise request well inside the bound, and from then on asks again
 * (another finalise, which reports a run still going as `processing`) until the run ends. A request
 * that waited longer would retry only once the claim had gone stale, and error its own build.
 */

/** One finalise request's wait for its answer; past it the request is abandoned and sent again. */
export const FINALIZE_TIMEOUT_MS = 2 * 60_000;

/**
 * How long the CLI keeps finalising a build the server has not finished measuring, in all: past
 * the server's bound plus one request, so a run that died is seen to have died, not waited on. No
 * finalise request, a retry of one included, starts after it, so a server that stops answering
 * ends the upload within it plus one `FINALIZE_TIMEOUT_MS`.
 */
export const FINALISE_BUDGET_MS = 10 * 60_000;

/**
 * The waits between finalises that met a run still going: short at first, then every 15 s, until
 * the run ends or `FINALISE_BUDGET_MS` has passed.
 */
export const FINALISE_POLL_DELAYS_MS = [2000, 5000, 10_000, 15_000];
