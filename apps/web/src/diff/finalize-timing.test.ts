import {
  FINALISE_BUDGET_MS,
  FINALIZE_TIMEOUT_MS,
} from "@slashsuite/pixelslash-engine/finalize-timing";
import { describe, expect, test } from "vitest";
import { STALE_PROCESSING_MS } from "./claim";

/**
 * The CLI's finalise and the server's claim on a run are two ends of one race. A finalise request
 * the CLI gives up on is sent again; if that retry lands after the claim went stale, a CI build is
 * errored as "the run measuring this build died" while its run may still be going. So the request
 * timeout stays well inside the bound, and the CLI's finalise budget outlasts the bound, so a run
 * that did die is seen dead and reported, not waited on.
 */
describe("the CLI's finalise timing against the server's claim", () => {
  test("a finalise request gives up at most halfway through the claim, so its retry finds it fresh", () => {
    expect(FINALIZE_TIMEOUT_MS).toBeLessThanOrEqual(STALE_PROCESSING_MS / 2);
  });

  test("the CLI keeps asking past the claim plus one request, so a dead run gets its answer", () => {
    expect(FINALISE_BUDGET_MS).toBeGreaterThan(STALE_PROCESSING_MS + FINALIZE_TIMEOUT_MS);
  });
});
