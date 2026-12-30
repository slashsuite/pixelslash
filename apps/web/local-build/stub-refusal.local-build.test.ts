import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { Log, LogLevel, Miniflare, convertV4MiniflareOptions } from "miniflare";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";

/**
 * A production build pointed at the GitHub stand-in does not start (PS-250): the stand-in lets
 * anyone sign in as anyone, so only `vite dev` and the `CLOUDFLARE_ENV=e2e` build may use it. This
 * builds the Worker as a stranger's deployment would (no `CLOUDFLARE_ENV`), then loads it in
 * workerd once with the stand-in's bases and once with GitHub's. The second load is also the
 * deployment with no Google client (PS-274): no Google button, and `/auth/google` is a 404.
 */

const WEB_ROOT = resolve(import.meta.dirname, "..");
const OUT = join(WEB_ROOT, ".wrangler/stub-refusal");
const DEPLOY_REDIRECT = join(WEB_ROOT, ".wrangler/deploy/config.json");
const PREVIEW_OUTPUT = join(WEB_ROOT, ".cloudflare/output");

// Even with --outDir, Vite replaces the shared preview and deploy targets. Move each
// aside before the build. A failed restore leaves the original beside its destination.
function withSavedOutput(path: string, build: () => void) {
  const saved = existsSync(path) ? `${path}.saved-${randomUUID()}` : null;
  if (saved) renameSync(path, saved);
  try {
    build();
  } finally {
    rmSync(path, { recursive: true, force: true });
    if (saved) renameSync(saved, path);
  }
}

type BuiltConfig = {
  main: string;
  compatibility_date: string;
  compatibility_flags?: string[];
  vars?: Record<string, string>;
};

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");

const isStringRecord = (value: unknown): value is Record<string, string> =>
  typeof value === "object" &&
  value !== null &&
  Object.values(value).every((v) => typeof v === "string");

/** The fields of the built `wrangler.json` this reads; anything else in it is a malformed build. */
function isBuiltConfig(value: unknown): value is BuiltConfig {
  if (typeof value !== "object" || value === null) return false;
  const field = (key: string): unknown => Object.getOwnPropertyDescriptor(value, key)?.value;
  const flags = field("compatibility_flags");
  const vars = field("vars");
  return (
    typeof field("main") === "string" &&
    typeof field("compatibility_date") === "string" &&
    (flags === undefined || isStrings(flags)) &&
    (vars === undefined || isStringRecord(vars))
  );
}

function modules(dir: string, main: string) {
  const found: { type: "ESModule" | "CompiledWasm"; path: string }[] = [];
  const walk = (current: string) => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (relative(dir, path) === main) continue;
      else if (/\.m?js$/.test(name)) found.push({ type: "ESModule", path: relative(dir, path) });
      else if (name.endsWith(".wasm"))
        found.push({ type: "CompiledWasm", path: relative(dir, path) });
    }
  };
  walk(dir);
  return [{ type: "ESModule" as const, path: main }, ...found];
}

type Page = { status: number; body: string };

/**
 * Load the built Worker with these GitHub bases: `why` is null when it starts, else why it did not;
 * `pages` is what it answered at each of `paths`.
 */
async function start(
  bases: { GITHUB_OAUTH_BASE: string; GITHUB_API_BASE: string },
  paths: string[] = [],
): Promise<{ why: string | null; pages: Record<string, Page> }> {
  const serverDir = join(OUT, "server");
  const config: unknown = JSON.parse(readFileSync(join(serverDir, "wrangler.json"), "utf8"));
  if (!isBuiltConfig(config)) throw new Error(`not a built wrangler.json in ${serverDir}`);
  const logged: string[] = [];
  const log = new (class extends Log {
    override logWithLevel(_level: LogLevel, message: string) {
      logged.push(message);
    }
  })(LogLevel.ERROR);
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      workers: [
        {
          name: "pixelslash-web",
          modulesRoot: serverDir,
          modules: modules(serverDir, config.main).map((m) => ({
            type: m.type,
            path: join(serverDir, m.path),
          })),
          compatibilityDate: config.compatibility_date,
          compatibilityFlags: config.compatibility_flags ?? [],
          bindings: { ...config.vars, ...bases },
        },
      ],
    }),
    log,
  });
  const pages: Record<string, Page> = {};
  try {
    await mf.ready;
    const res = await mf.dispatchFetch("http://localhost/");
    await res.arrayBuffer();
    if (res.status >= 500) return { why: `answered ${res.status}: ${logged.join("\n")}`, pages };
    await inOrder(paths, async (path) => {
      const page = await mf.dispatchFetch(`http://localhost${path}`, { redirect: "manual" });
      pages[path] = { status: page.status, body: await page.text() };
      return true;
    });
    return { why: null, pages };
  } catch (e) {
    return { why: `${e instanceof Error ? e.message : String(e)}\n${logged.join("\n")}`, pages };
  } finally {
    await mf.dispose().catch(() => {});
  }
}

describe("a production build and the GitHub stand-in", () => {
  beforeAll(() => {
    const env = { ...process.env };
    delete env["CLOUDFLARE_ENV"];
    delete env["PIXELSLASH_E2E"];
    const build = () => {
      const built = spawnSync("bunx", ["vite", "build", "--outDir", OUT], {
        cwd: WEB_ROOT,
        env,
        encoding: "utf8",
      });
      if (built.status !== 0) throw new Error(`vite build: ${built.stderr || built.stdout}`);
    };
    withSavedOutput(PREVIEW_OUTPUT, () => withSavedOutput(DEPLOY_REDIRECT, build));
  });

  afterAll(() => rmSync(OUT, { recursive: true, force: true }));

  test("pointed at the stand-in, it does not start, and says why", async () => {
    const stub = "http://localhost:4174";
    const { why } = await start({ GITHUB_OAUTH_BASE: stub, GITHUB_API_BASE: stub });
    expect(why).toContain("refusing to start: GITHUB_OAUTH_BASE is http://localhost:4174");
  });

  test("pointed at GitHub, the same build starts; with no Google client, no Google sign-in", async () => {
    const { why, pages } = await start(
      { GITHUB_OAUTH_BASE: "https://github.com", GITHUB_API_BASE: "https://api.github.com" },
      ["/", "/auth/google", "/auth/google/callback"],
    );
    expect(why).toBeNull();
    expect(pages["/"]?.body).toContain("Sign in with GitHub");
    expect(pages["/"]?.body).not.toContain("Sign in with Google");
    expect(pages["/auth/google"]?.status).toBe(404);
    expect(pages["/auth/google/callback"]?.status).toBe(404);
  });
});
