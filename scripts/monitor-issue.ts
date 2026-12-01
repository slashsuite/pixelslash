/**
 * Keeps one GitHub issue in step with the scheduled production smoke (.github/workflows/monitor.yml):
 *
 *   bun scripts/monitor-issue.ts <fail|pass> <run url> [base url]
 *
 * fail: with no open issue labelled `production-down`, makes sure the label exists and opens one; with
 * one open, comments the run on it. pass: closes the open one with a comment naming the run, and does
 * nothing when none is open. It talks to GitHub only through the `gh` on PATH (GH_TOKEN and GH_REPO
 * from the env), so a stub `gh` that records its argv proves it locally.
 */

export const LABEL = "production-down";

type Gh = (args: string[]) => Promise<string>;

async function gh(args: string[]): Promise<string> {
  const proc = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`gh ${args.join(" ")} exited ${code}: ${err.trim()}`);
  return out;
}

/** The oldest open `production-down` issue's number, or undefined. */
async function openIssue(run: Gh): Promise<number | undefined> {
  const out = await run(["issue", "list", "--label", LABEL, "--state", "open", "--json", "number"]);
  const issues: unknown = JSON.parse(out || "[]");
  if (!Array.isArray(issues)) throw new Error(`gh issue list did not answer a list: ${out}`);
  const numbers: number[] = issues.map((i: unknown) =>
    typeof i === "object" && i !== null && "number" in i && typeof i.number === "number"
      ? i.number
      : Number.NaN,
  );
  if (numbers.some(Number.isNaN))
    throw new Error(`gh issue list answered an issue with no number: ${out}`);
  return numbers.toSorted((a, b) => a - b)[0];
}

export async function monitorIssue(
  outcome: "fail" | "pass",
  runUrl: string,
  baseUrl: string,
  run: Gh = gh,
): Promise<string> {
  const open = await openIssue(run);
  if (outcome === "pass") {
    if (open === undefined) return "green, no open issue";
    await run(["issue", "close", String(open), "--comment", `Green again: ${runUrl}`]);
    return `closed #${open}`;
  }
  if (open !== undefined) {
    await run(["issue", "comment", String(open), "--body", `Still failing: ${runUrl}`]);
    return `commented on #${open}`;
  }
  // --force makes it idempotent: an existing label is kept (its colour and text set again), not an error.
  await run([
    "label",
    "create",
    LABEL,
    "--force",
    "--color",
    "B60205",
    "--description",
    "The scheduled production smoke is failing",
  ]);
  await run([
    "issue",
    "create",
    "--title",
    `Production smoke failing: ${baseUrl}`,
    "--label",
    LABEL,
    "--body",
    `The scheduled smoke against ${baseUrl} failed: ${runUrl}\n\nEach later failing run comments here, and the next green run closes this issue.`,
  ]);
  return "opened an issue";
}

if (import.meta.main) {
  const [outcome, runUrl, baseUrl = "https://pixelslash.dev"] = Bun.argv.slice(2);
  if ((outcome !== "fail" && outcome !== "pass") || !runUrl) {
    console.error("usage: bun scripts/monitor-issue.ts <fail|pass> <run url> [base url]");
    process.exit(2);
  }
  console.log(await monitorIssue(outcome, runUrl, baseUrl));
}
