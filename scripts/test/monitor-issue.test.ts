import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";

// Runs the script as the workflow does, with a stub `gh` first on PATH that records each argv (one
// record per call: each argument ends in a unit separator, each call in a record separator, so an
// argument may hold a newline) and answers `issue list` with GH_STUB_OPEN.
const dir = mkdtempSync(join(tmpdir(), "monitor-issue-"));
const stub = join(dir, "gh");
writeFileSync(
  stub,
  `#!/usr/bin/env bash
printf '%s\\037' "$@" >> "$GH_STUB_LOG"
printf '\\036' >> "$GH_STUB_LOG"
if [ "$1 $2" = "issue list" ]; then printf '%s' "$GH_STUB_OPEN"; fi
`,
);
chmodSync(stub, 0o755);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const script = join(import.meta.dirname, "..", "monitor-issue.ts");
const RUN = "https://github.com/o/r/actions/runs/1";

async function run(outcome: string, open: string, name: string) {
  const log = join(dir, `${name}.log`);
  writeFileSync(log, "");
  const proc = Bun.spawn(["bun", script, outcome, RUN, "https://pixelslash.dev"], {
    env: {
      ...process.env,
      PATH: `${dir}:${process.env["PATH"]}`,
      GH_STUB_LOG: log,
      GH_STUB_OPEN: open,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const calls = readFileSync(log, "utf8").split("\x1e").filter(Boolean);
  return { code, stdout: stdout.trim(), calls: calls.map((c) => c.split("\x1f").slice(0, -1)) };
}

const LIST = ["issue", "list", "--label", "production-down", "--state", "open", "--json", "number"];

describe("monitor-issue", () => {
  test("a failure with no open issue creates the label and opens one", async () => {
    const r = await run("fail", "[]", "fail-none");
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("opened an issue");
    expect(r.calls).toHaveLength(3);
    expect(r.calls[0]).toEqual(LIST);
    expect(r.calls[1]?.slice(0, 4)).toEqual(["label", "create", "production-down", "--force"]);
    expect(r.calls[2]).toEqual([
      "issue",
      "create",
      "--title",
      "Production smoke failing: https://pixelslash.dev",
      "--label",
      "production-down",
      "--body",
      expect.stringContaining(RUN),
    ]);
  });

  test("a failure with one open comments the run on it", async () => {
    const r = await run("fail", '[{"number":42}]', "fail-open");
    expect(r.stdout).toBe("commented on #42");
    expect(r.calls).toEqual([LIST, ["issue", "comment", "42", "--body", `Still failing: ${RUN}`]]);
  });

  test("a green run closes the open one with the run's link", async () => {
    const r = await run("pass", '[{"number":42}]', "pass-open");
    expect(r.stdout).toBe("closed #42");
    expect(r.calls).toEqual([LIST, ["issue", "close", "42", "--comment", `Green again: ${RUN}`]]);
  });

  test("a green run with nothing open only reads", async () => {
    const r = await run("pass", "[]", "pass-none");
    expect(r.stdout).toBe("green, no open issue");
    expect(r.calls).toEqual([LIST]);
  });

  test("an issue list it cannot read fails the script", async () => {
    const r = await run("fail", "not json", "bad");
    expect(r.code).not.toBe(0);
  });
});
