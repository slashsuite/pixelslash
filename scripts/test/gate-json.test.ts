import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

const root = join(import.meta.dirname, "../..");
type Job = Record<string, unknown>;

function isRecord(value: unknown): value is Job {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Job {
  if (!isRecord(value)) {
    throw new Error("Expected a mapping");
  }
  return value;
}

function workflow(name: string) {
  return record(Bun.YAML.parse(readFileSync(join(root, ".github/workflows", name), "utf8")));
}

const reporting = workflow("audit.yml");
const local = record(JSON.parse(readFileSync(join(root, "gate.json"), "utf8")));
const gate = record(record(workflow("ci.yml").jobs).gate);
const audit = record(record(reporting.jobs).audit);

// Action steps and machine setup are outside the local gate.
function commands(job: Job) {
  if (!Array.isArray(job.steps)) throw new Error("Missing steps");
  return job.steps.map(record).flatMap((step) => {
    const run = typeof step.run === "string" ? step.run.trim() : undefined;
    if (!run || run === "rustup toolchain install") return [];
    expect(step["working-directory"]).toBeUndefined();
    expect(step.if).toBeUndefined();
    return [{ run, step }];
  });
}

// Stub command exits without running the workflows or contacting the registry.
function succeeds(job: Job, exits: Record<string, number>) {
  const failed = commands(job).some(
    ({ run, step }) => (exits[run] ?? 0) !== 0 && !step["continue-on-error"],
  );
  return !failed || job["continue-on-error"] === true;
}

test("gate.json runs what CI's gate job runs, in the same order", () => {
  const runs = (job: Job) => commands(job).map((step) => step.run);
  expect(runs(local)).toEqual(runs(gate));
  expect(runs(gate).join("\n")).not.toMatch(/\baudit\b/);
});

for (const [name, job] of Object.entries({ local, gate })) {
  test(`${name} ignores npm advisories but blocks on tests and both Rust checks`, () => {
    expect(succeeds(job, { "bun run audit": 1 })).toBe(true);
    for (const run of [
      "bun run test",
      "cargo deny --manifest-path engines/wasm/Cargo.toml --locked check",
      "cargo deny --manifest-path engines/wasm/native/Cargo.toml --locked check",
    ]) {
      expect(succeeds(job, { [run]: 1 }), run).toBe(false);
    }
  });
}

test("daily and manual audits on main report failures", () => {
  expect(reporting.on).toEqual({ schedule: [{ cron: "37 5 * * *" }], workflow_dispatch: null });
  expect(reporting.permissions).toEqual({ contents: "read" });
  expect(audit.if).toBe("github.ref == 'refs/heads/main'");
  expect(commands(audit).map(({ step }) => step)).toEqual([
    { run: "bun install --frozen-lockfile" },
    { name: "audit", run: "bun run audit" },
  ]);
  expect(succeeds(audit, {})).toBe(true);
  expect(succeeds(audit, { "bun run audit": 1 })).toBe(false);
});
