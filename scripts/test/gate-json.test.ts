import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

// gate.json at the root lists the steps a local gate runs. It must run what CI's `gate` job runs, in the
// same order, so a change to one without the other fails here. Machine setup is not a gate step.
const machineSetup = new Set(["rustup toolchain install"]);

const root = join(import.meta.dirname, "../..");
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function ciRuns(): string[] {
  const ci: unknown = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"));
  const jobs = isRecord(ci) ? ci.jobs : undefined;
  const gate = isRecord(jobs) ? jobs.gate : undefined;
  if (!isRecord(gate)) throw new Error("ci.yml has no gate job");
  return list(gate.steps)
    .map((s) => (isRecord(s) && typeof s.run === "string" ? s.run.trim() : undefined))
    .filter((r): r is string => r !== undefined && !machineSetup.has(r));
}

function gateRuns(): string[] {
  const gate: unknown = JSON.parse(readFileSync(join(root, "gate.json"), "utf8"));
  return list(isRecord(gate) ? gate.steps : undefined).map((s) =>
    isRecord(s) && typeof s.run === "string" ? s.run : "",
  );
}

test("gate.json runs what CI's gate job runs, in the same order", () => {
  const ci = ciRuns();
  expect(ci.length).toBeGreaterThan(0);
  expect(gateRuns()).toEqual(ci);
});
