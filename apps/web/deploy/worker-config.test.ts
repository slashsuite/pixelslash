import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { scripts } from "../package.json";

const web = join(import.meta.dirname, "..");
const build = "CLOUDFLARE_ENV=production bun run build";
const config = "dist/server/wrangler.json";
const deploy = `env -u CLOUDFLARE_ENV bunx wrangler deploy --config ${config}`;
const production = `${deploy} --name pixelslash-web-production --var SENTRY_RELEASE:"$(git rev-parse --short HEAD)"`;

function mapping(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected mapping");
  return Object.fromEntries(Object.entries(value));
}

const releaseCommand =
  /\b(?:bun run (?:build|check:production)|wrangler (?:deploy|d1 migrations apply))\b/;

function commands(file: string, job: string) {
  const path = join(web, "../../.github/workflows", file);
  const workflow = mapping(Bun.YAML.parse(readFileSync(path, "utf8")));
  const { steps } = mapping(mapping(workflow.jobs)[job]);
  if (!Array.isArray(steps)) throw new Error("Missing steps");
  return steps.map(mapping).flatMap((step) => {
    if (step["working-directory"] !== "apps/web" || typeof step.run !== "string") return [];
    if (!releaseCommand.test(step.run)) return [];
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
    return step.run.trim().split("\n");
  });
}

// A dry run skips Wrangler's mixed-output guard. Check the actual release command separately.
test("Deploy checks the generated target before D1 and ships that config with the release", () => {
  expect(commands("deploy.yml", "deploy")).toEqual([
    build,
    "bun run check:production",
    "bunx wrangler d1 migrations apply pixelslash --remote --env production",
    production,
  ]);
});

test("CI dry runs select the built Worker and only production pins the name", () => {
  expect(commands("ci.yml", "web")).toEqual([
    `${deploy} --dry-run --outdir "$RUNNER_TEMP/ps-web-dry"`,
    build,
    "bun run check:production",
    `${production} --dry-run --outdir "$RUNNER_TEMP/ps-web-dry-production"`,
  ]);
});

test("package deploy keeps the caller's environment only for the build", () => {
  expect(scripts.deploy).toBe(
    `bun run build && env -u CLOUDFLARE_ENV wrangler deploy --config ${config}`,
  );
});

test("production preflight refuses a missing config, wrong Worker or different domain", () => {
  const cwd = mkdtempSync(join(tmpdir(), "worker-target-"));
  const check = () => Bun.spawnSync(["bun", "run", "check:production"], { cwd }).exitCode;
  try {
    copyFileSync(join(web, "package.json"), join(cwd, "package.json"));
    mkdirSync(join(cwd, "dist/server"), { recursive: true });
    expect(check()).not.toBe(0);
    const name = "pixelslash-web-production";
    const route = { pattern: "pixelslash.dev", custom_domain: true };
    for (const target of [
      { name: "pixelslash-web", routes: [route] },
      { name, routes: [{ ...route, pattern: "other.example" }] },
      { name, routes: [{ ...route, custom_domain: false }] },
      { name, routes: [route, { ...route, pattern: "other.example" }] },
    ]) {
      writeFileSync(join(cwd, config), JSON.stringify(target));
      expect(check()).not.toBe(0);
    }
    writeFileSync(join(cwd, config), JSON.stringify({ name, routes: [route] }));
    expect(check()).toBe(0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
