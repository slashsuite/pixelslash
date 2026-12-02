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
      "/e/ok": '{"workflow_run":{"id":100}}',
      "/e/bad": "{",
    };
    const readEvent = async (path: string) => events[path];
    // [GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, sent]: a chained run sends the run it follows; a
    // dispatch, a schedule, no trigger or an unreadable payload sends none.
    const cases: [string | undefined, string | undefined, number | null][] = [
      ["pull_request", undefined, 102],
      ["push", undefined, 102],
      ["workflow_run", "/e/ok", 100],
      ["workflow_dispatch", undefined, null],
      ["schedule", undefined, null],
      [undefined, undefined, null],
      ["workflow_run", undefined, null],
      ["workflow_run", "/e/missing", null],
      ["workflow_run", "/e/bad", null],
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
