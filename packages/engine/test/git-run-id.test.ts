import { afterAll, describe, expect, test } from "vitest";
import { join } from "node:path";
import { gitContext } from "../src/git.ts";
import { inOrder } from "../src/in-order.ts";
import { cleanup, gitOpts, repo, tmp } from "./upload-fixtures.ts";

afterAll(cleanup);

describe("gitContext's run id", () => {
  test("the run id is the run the push started, and none for any other trigger", async () => {
    const { dir } = await repo(1, 1);
    const events: Record<string, string> = {
      "/e/ok": '{"workflow_run":{"id":100,"event":"pull_request"}}',
      "/e/bad": "{",
      "/e/chained": '{"workflow_run":{"id":100,"event":"workflow_run"}}',
      "/e/dispatched": '{"workflow_run":{"id":100,"event":"workflow_dispatch"}}',
      "/e/target": '{"workflow_run":{"id":100,"event":"pull_request_target"}}',
      "/e/zero": '{"workflow_run":{"id":0,"event":"pull_request"}}',
      "/e/negative": '{"workflow_run":{"id":-1,"event":"pull_request"}}',
      "/e/fraction": '{"workflow_run":{"id":1.5,"event":"pull_request"}}',
      "/e/string": '{"workflow_run":{"id":"100","event":"pull_request"}}',
    };
    const readEvent = async (path: string) => events[path];
    // [GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, sent]: a chained run sends the run it follows; a
    // dispatch, no trigger or an unreadable payload sends none.
    const cases: [string | undefined, string | undefined, number | null][] = [
      ["pull_request", undefined, 102],
      ["push", undefined, 102],
      ["pull_request_target", undefined, 102],
      ["workflow_run", "/e/target", 100],
      ["workflow_run", "/e/ok", 100],
      ["workflow_dispatch", undefined, null],
      [undefined, undefined, null],
      ["workflow_run", undefined, null],
      ["workflow_run", "/e/missing", null],
      ["workflow_run", "/e/bad", null],
      // The run it follows was not started by a push: chained twice, or dispatched.
      ["workflow_run", "/e/chained", null],
      ["workflow_run", "/e/dispatched", null],
      // An id that is not a positive integer is not a run.
      ["workflow_run", "/e/zero", null],
      ["workflow_run", "/e/negative", null],
      ["workflow_run", "/e/fraction", null],
      ["workflow_run", "/e/string", null],
    ];
    await inOrder(cases, async ([GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, sent]) => {
      const env = { GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_RUN_ID: "102" };
      expect((await gitContext(gitOpts(dir, { env, readEvent }))).ciRunId).toBe(sent);
      return true;
    });
    // By default the payload is the file GITHUB_EVENT_PATH names.
    const path = join(await tmp(), "event.json");
    await Bun.write(path, events["/e/ok"] ?? "");
    const env = {
      GITHUB_EVENT_NAME: "workflow_run",
      GITHUB_EVENT_PATH: path,
      GITHUB_RUN_ID: "103",
    };
    expect((await gitContext(gitOpts(dir, { env }))).ciRunId).toBe(100);
  });
});
