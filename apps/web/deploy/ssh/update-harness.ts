import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "bun:sqlite";
import { expect } from "vitest";

// update.sh, the CT-side half of a LAN deploy, run against temp directories. The root-only pieces
// are stubbed: `runuser` runs its command as this user; `systemctl`, `journalctl`, `bun` and `bunx`
// only log. `wait_for_port` is replaced after the script is sourced: :3000 never opens while
// `current` is a release holding a BROKEN file, which stands in for a serve.ts that exits. `bunx`
// answers `wrangler d1 execute` from a real SQLite file (the builds table the test fills), so the
// in-flight build check runs its real SQL; everything else it only logs.
const SCRIPT = fileURLToPath(new URL("./update.sh", import.meta.url));
const LAN = fileURLToPath(new URL(".", import.meta.url));
export const UNITS = ["pixelslash-stub.service", "pixelslash-web.service"];
export const RENDER_UNIT = "pixelslash-render.service";
export const WATCHDOG_UNITS = ["pixelslash-watchdog.service", "pixelslash-watchdog.timer"];

let root = "";
/** Remove the run's temp directory; each test file calls it from `afterEach`. */
export const cleanup = () => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
};

export function setup() {
  root = realpathSync(mkdtempSync(join(tmpdir(), "update-sh-")));
  const home = join(root, "home");
  const legacyWeb = join(home, "pixelslash/apps/web");
  const stubs = join(root, "stubs");
  const unitDir = join(root, "units");
  const log = join(root, "commands.log");

  // The checkout the CT served from before PS-225: its state and its secrets.
  mkdirSync(join(legacyWeb, ".wrangler/state/v3"), { recursive: true });
  writeFileSync(join(legacyWeb, ".wrangler/state/v3/builds"), "42 builds\n");
  writeFileSync(join(legacyWeb, ".dev.vars.e2e"), "IMAGE_SIGNING_SECRET=ct-secret\n");
  mkdirSync(unitDir);

  mkdirSync(stubs);
  const stub = (name: string, body: string) => {
    writeFileSync(join(stubs, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(stubs, name), 0o755);
  };
  stub("runuser", 'while [[ $1 != -- ]]; do shift; done\nshift\nexec "$@"');
  // The renderer's user: `id` says it exists, so `useradd` is never reached; `chown` only logs.
  for (const name of ["systemctl", "journalctl", "chown", "useradd"])
    stub(name, `echo "${name} $* @ $PWD" >>"$STUB_LOG"`);
  // Run the actual permission preparation. Only the browser install and launches
  // are simulated. The render check starts with an empty environment.
  stub(
    "bun",
    `
if [[ $3 == - && ( $4 || -e "${root}/probe" ) ]]; then exec "${process.execPath}" "$@"; fi
if [[ $1 == install && -f apps/web/deploy/ssh/render-worker.ts ]]; then
  ${modules}
fi
if [[ $1 == --no-install ]]; then
  [[ $PIXELSLASH_RENDER_SANDBOX == 1 && -z $STUB_LOG ]] || exit 1
  shift 2
fi
echo "bun $* @ $PWD" >>"${log}"
[[ "$*" != "$(cat "${root}/fail" 2>/dev/null)" ]]
`,
  );
  stub("bunx", bunxBody());
  stub("id", "exit 0");

  const db = new Database(join(root, "d1.sqlite"));
  db.run("CREATE TABLE builds (id TEXT PRIMARY KEY, status TEXT, processing_started_at INTEGER)");
  const build = (id: string, status: string, startedAgoMs: number | null) =>
    db.run("INSERT INTO builds VALUES (?, ?, ?)", [
      id,
      status,
      startedAgoMs === null ? null : Date.now() - startedAgoMs,
    ]);

  return {
    build,
    home,
    legacyWeb,
    stubs,
    unitDir,
    log,
    releases: join(home, "releases"),
  };
}

export type Setup = ReturnType<typeof setup>;

/** `bunx`: logs; and answers `wrangler d1 execute --command SQL` from $STUB_DB as wrangler's --json. */
export function bunxBody(rest = ""): string {
  return [
    'echo "bunx $* @ $PWD" >>"$STUB_LOG"',
    'if [[ " $* " == *" d1 execute "* ]]; then',
    '  sql=""; for ((i = 1; i <= $#; i++)); do [[ ${!i} == --command ]] && { j=$((i + 1)); sql=${!j}; }; done',
    `  exec "${process.execPath}" -e 'const {Database}=require("bun:sqlite");` +
      `console.log(JSON.stringify([{results:new Database(process.argv.at(-2)).query(process.argv.at(-1)).all(),success:true}]))' "$STUB_DB" "$sql"`,
    "fi",
    rest,
  ].join("\n");
}

// The secrets release.sh adds to a release: the Sentry DSN when PIXELSLASH_SENTRY_DSN is set, and
// the others by file name (`.github-app-id`, ...).
function carry(dir: string, sentryDsn: string, carried: Record<string, string>) {
  if (sentryDsn) writeFileSync(join(dir, ".sentry-dsn"), `${sentryDsn}\n`, { mode: 0o600 });
  for (const [file, value] of Object.entries(carried))
    writeFileSync(join(dir, file), `${value}\n`, { mode: 0o600 });
}

// Mirror the production layout without downloading packages in a test.
const modules = `mkdir -p node_modules/.bun apps/web/node_modules/@slashsuite packages/engine/node_modules
ln -s ../../../../packages/engine apps/web/node_modules/@slashsuite/pixelslash-engine
for pkg in playwright playwright-core axe-core pngjs; do
  mkdir -p "node_modules/.bun/$pkg@1/node_modules/$pkg"
  ln -s "../../../node_modules/.bun/$pkg@1/node_modules/$pkg" "packages/engine/node_modules/$pkg"
done
ln -s ../../playwright-core@1/node_modules/playwright-core node_modules/.bun/playwright@1/node_modules/playwright-core`;

export function renderFiles(dir: string) {
  for (const path of [
    "package.json",
    "tsconfig.base.json",
    "apps/web/package.json",
    "apps/web/tsconfig.json",
    "packages/engine/package.json",
    "packages/engine/tsconfig.json",
    "packages/engine/src",
    "packages/engine/wasm/diff.wasm",
    "apps/web/deploy/ssh/render-worker.ts",
    "apps/web/deploy/ssh/render-browser.ts",
    ...[...UNITS, RENDER_UNIT].map((unit) => `apps/web/deploy/ssh/${unit}`),
  ])
    cpSync(join(LAN, "../../../..", path), join(dir, path), { recursive: true });
}

// A release tarball as release.sh packs it, cut down to what update.sh touches.
export function pack(
  sha: string,
  {
    broken = false,
    sentryDsn = "",
    carried = {},
    render = false,
  }: {
    broken?: boolean;
    sentryDsn?: string;
    carried?: Record<string, string>;
    /** Whether the release has the bundle renderer's unit. */
    render?: boolean;
  } = {},
) {
  const dir = join(root, "pack", sha);
  mkdirSync(join(dir, "apps/web/deploy/ssh"), { recursive: true });
  const units = [...UNITS, ...WATCHDOG_UNITS, "watchdog.sh"];
  if (render) renderFiles(dir);
  for (const unit of units) copyFileSync(join(LAN, unit), join(dir, "apps/web/deploy/ssh", unit));
  mkdirSync(join(dir, "apps/web/dist/server"), { recursive: true });
  writeFileSync(join(dir, "apps/web/dist/server/index.js"), `// ${sha}\n`);
  if (broken) writeFileSync(join(dir, "apps/web/BROKEN"), "");
  carry(dir, sentryDsn, carried);
  const tarball = join(root, `pixelslash-${sha}.tar.gz`);
  const tar = spawnSync("tar", ["-czf", tarball, "-C", dir, "."]);
  expect(tar.status).toBe(0);
  return tarball;
}

/**
 * A release already serving, as a deploy leaves it (its files unpacked under `releases`, `current`
 * pointing at it), without running update.sh. For a test about the deploy AFTER it: a deploy spawns
 * a long chain of small processes (see DEPLOY_TIMEOUT).
 */
export function serve(s: Setup, sha: string, opts: Parameters<typeof pack>[1] = {}) {
  const rel = join(s.releases, sha);
  mkdirSync(rel, { recursive: true });
  expect(spawnSync("tar", ["-xzf", pack(sha, opts), "-C", rel]).status).toBe(0);
  if (opts.render) expect(spawnSync("bash", ["-ec", modules], { cwd: rel }).status).toBe(0);
  // what unpack_release adds: the release's link to the state shared by every release
  mkdirSync(join(rel, "apps/web/.wrangler"), { recursive: true });
  symlinkSync(join(s.legacyWeb, ".wrangler/state"), join(rel, "apps/web/.wrangler/state"));
  symlinkSync(rel, join(s.releases, "current"));
}

/**
 * The time limit for a test that runs deploy(). One deploy is a long chain of short processes
 * (bash, tar, the stubs, a bun per D1 query), all inside one spawnSync that blocks the worker, so
 * any stall of that chain counts against the test. A one-deploy test once ran past 5 s, Vitest's
 * default, on a CI runner, where the same test took 1 s on a retry and 0.3 s on a green run.
 * Every describe that deploys takes this as its floor.
 */
export const DEPLOY_TIMEOUT = 20_000;

export function deploy(s: Setup, tarball: string, env: Record<string, string> = {}) {
  writeFileSync(s.log, "");
  const harness = [
    'source "$1"',
    "wait_for_port() { [[ $1 != 3000 || ! -e $CURRENT/apps/web/BROKEN ]]; }",
    'main "$2"',
  ].join("\n");
  const result = spawnSync("bash", ["-c", harness, "_", SCRIPT, tarball], {
    env: {
      ...process.env,
      PIXELSLASH_HOME: s.home,
      PIXELSLASH_APP_PATH: `${s.stubs}:/usr/bin:/bin`,
      PIXELSLASH_UNIT_DIR: s.unitDir,
      PIXELSLASH_WATCHDOG_BIN: join(root, "watchdog-bin"),
      PIXELSLASH_D1_RETRY_SLEEP: "0",
      PIXELSLASH_RENDER_HOME: join(root, "render-home"),
      STUB_LOG: s.log,
      STUB_DB: join(root, "d1.sqlite"),
      PATH: `${s.stubs}:${process.env["PATH"]}`,
      ...env,
    },
    encoding: "utf8",
  });
  return {
    status: result.status,
    stderr: result.stderr,
    commands: readFileSync(s.log, "utf8").split("\n").filter(Boolean),
  };
}

export const varsOf = (rel: string) =>
  readFileSync(join(rel, "apps/web/dist/server/.dev.vars"), "utf8");
export const current = (s: Setup) => readlinkSync(join(s.releases, "current"));
export const releaseNames = (s: Setup) =>
  readdirSync(s.releases)
    .filter((name) => name !== "current")
    .toSorted();
