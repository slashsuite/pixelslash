# Contributor reference

Use the relevant section from the [contributor instructions](../AGENTS.md).
Run commands from the worktree root unless the command or its instructions name another directory.

## Workspace and dependencies

Use this section when setting up a worktree, choosing a project, or changing dependencies.

The repo is a small moon workspace (`@moonrepo/cli` is pinned in `package.json`) on Bun
workspaces. `.moon/workspace.yml` lists the projects, each has a `moon.yml`, and `.moon/tasks/*.yml`
holds what they inherit:

| Project | Path | What it is |
| --- | --- | --- |
| `engine` | `packages/engine` | capture, diff, the DS judge, Figma rasters, the run store, the report |
| `cli` | `packages/cli` | the `pixelslash` bin: argv, stdout and exit codes, over `@slashsuite/pixelslash-engine` |
| `web` | `apps/web` | the hosted review app: TanStack Start on Cloudflare Workers, D1 via Drizzle, R2, GitHub sign-in |
| `scripts` | `scripts` | `check-slop.ts`, `check-dashes.ts`, `write-fixtures.ts` and `site-images/` (the hero and report images slashslash.build reads); typecheck, lint and the test of `check-dashes.ts` |
| `wasm` | `engines/wasm` | the Rust diff module (`diff.wasm`, committed under `packages/engine/wasm`) and its bench-only native build in `native/`; `cargo fmt --check` and clippy in `lint`, `cargo test` and `wasm:wasm-check` (what `bun run wasm:check` runs) in `test` |
| `bench` | `bench` | the Argos benchmark: main and held-out corpora, runner, scoring (`bun run bench`, no VM: Argos's verdicts are cached; `bun run bench:check` is the regression guard, and `bun run test` runs it too; see the [benchmark README](../bench/README.md)). The VM is needed only for `--refresh-argos` |
| `example` | `examples/playwright-node` | the npm sample, outside the Bun workspace: only `typecheck`, which checks its spec against the helper's shipped declarations (`packages/playwright/types`) through `tsconfig.workspace.json`. `bun run check:example` (CI's `example` job) installs and runs it the npm way |

`bunfig.toml` sets `[install] linker = "isolated"`: a package sees its own
declared dependencies and the root's, not another package's. Declare what a
package imports in that package's `package.json`; do not lean on a sibling's.
The capture image copies only the package manifests, never the bunfig, so it
still installs hoisted; its PNG hashes matched main's when the linker landed.
`bunfig.toml` also sets `[install] globalStore = true`: most packages in `node_modules`
are symlinks into one shared store under the Bun cache, not per-worktree
copies. `globalStore = false` is the project-wide fallback.

**One version per dependency: the catalog.** A dependency two packages share takes its version from
the root `package.json`: `catalog` for most, `catalogs.<name>` for a group that must move together
(`playwright`, `react`, `tailwind`, `tanstack`). A package names it as `catalog:` or
`catalog:<name>`, and Dependabot bumps the catalog. Two exceptions keep a plain version: the runtime
`dependencies` of the two npm packages (`packages/cli`, `packages/playwright`), because `npm pack`
ships them as written, and the UISlash kit (`@slashsuite/themes`, `@slashsuite/ui-react`), upgraded
on its own. `scripts/test/catalog.test.ts` fails when a dependency resolves to two versions, when a
shared one skips the catalog, or when the npm sample falls off the catalog's major (Dependabot bumps
the sample in its own npm pull request).

For a fresh worktree, use `bun install --frozen-lockfile` before running moon.
Use `bun install` when a dependency change needs to update the lockfile.
The [gate](../AGENTS.md#the-gate) uses the pinned Rust toolchain with Clippy and Rustfmt.
Install Cargo Deny once per machine with `cargo install cargo-deny --locked`.
Before running tests that launch a browser, install the capture engine's Chromium with
`(cd packages/engine && bunx playwright install chromium-headless-shell)`.
CI installs the matching system libraries and browser through the
[Playwright action](../.github/actions/playwright/action.yml).

## Moon tasks and the local cache

Use this section to run a single project, diagnose a missing tool, or understand a cached result.

The root scripts use `scripts/moon.ts` to put the root's `node_modules/.bin` on PATH for
tools such as `tsc` and `oxlint`. The wrapper runs `moon run --concurrency 3 :typecheck`,
`moon run --concurrency 3 :lint` or `moon run --concurrency 3 :test` for the respective Bun
scripts. The `bench` and `bench:check` scripts also use it. A bare `bunx moon run :test`
skips the wrapper. Use `bun run test` or `bun scripts/moon.ts run :test`.

For one project, use `bunx moon run engine:test` or `bunx moon run cli:lint`.
A task ID cannot hold a colon, so the Playwright suites use `test-e2e` (`bunx moon run web:test-e2e`).
`bun run typecheck` runs strict TypeScript. `bun run lint` runs type-aware oxlint with
`--deny-warnings`, `check-slop`, `check-dashes` and Knip. The dash check rejects em and en
dashes in tracked text.

Moon caches locally in `.moon/cache`. Add `--force` to rerun a task.
Moon has no `^default`. TypeScript tasks hash the whole repo with the output exclusions in
[`.moon/tasks/ts.yml`](../.moon/tasks/ts.yml). Every task also hashes the root inputs in
[`.moon/tasks/all.yml`](../.moon/tasks/all.yml).
Moon uses the installed Bun and dependencies (`pipeline.installDependencies: false`,
with no `.moon/toolchains.yml`). CI fetches full history and sets `MOON_BASE=origin/main`
because moon diffs the head against the base before running a task.

## The remote cache

Use this section when a gate reports a cache warning or when changing cache access.

moon shares task outputs through an HTTP remote cache (`remote:` in
`.moon/workspace.yml`). It answers no request without a bearer token, reads included; moon sends the
value of `MOON_REMOTE_TOKEN`. In CI the `gate` and `web` jobs read it with the repo secret
`MOON_CACHE_READ_TOKEN`. Only a push to `main` writes: the `gate` job then enters the `moon-cache-write`
environment, which only `main` may deploy to and which alone holds `MOON_CACHE_WRITE_TOKEN`, so a branch
cannot poison the cache. A pull request's uploads are refused (a WARN per task, not a failure). A fork's
pull request and a release (a tag; `release.yml` passes no secrets) run with no token and uncached. The
write token is never a plain repository secret, since a same-repo pull request can read those. A task
output over 100 MB does not upload (the host's request cap); the largest today is about 4 MB compressed.
Outside CI moon only downloads (`cache.localReadOnly`). Without a token, moon logs
`Failed to connect to storage backend, disabling it ... (401 Unauthorized)` and uses
`.moon/cache` alone. A contributor who has a read token may set `MOON_REMOTE_TOKEN` to it.

## npm advisory checks

Use this section when checking npm advisories or changing the audit exception.

Run `bun run audit` manually to check npm advisories. The audit workflow runs it daily at 05:37 UTC and on manual dispatch on main. Failures appear in Actions independently of the pull request gate.
`bun run audit` ignores one advisory, GHSA-67mh-4wv8-2f99: it affects only esbuild's dev `serve`, and the vulnerable esbuild 0.18.20 comes only through drizzle-kit 0.31.11 > @esbuild-kit/core-utils, which loads the config with the transform API and never serves. PS-821 removes the ignore when drizzle-kit 1.0 is stable.

## Test layers

Use this section when adding a test, debugging a built artifact check, or running deployed smoke.

Tests live in `packages/*/test/` and run with `bun --bun vitest`, because the
code and tests use Bun APIs (`Bun.file`, `Bun.serve`, `Bun.spawn`).
Real-browser tests run on Chromium only; Firefox and WebKit are never used in testing.

Pick the lowest of the four [test layers](testing.md) that proves the behavior.
Add a unit test when it closes a coverage gap. A check of a local build on local data is
integration. Smoke checks run on a deployed build. The two built artifact targets run
separately from `bun run test` and the web target needs a local build and a port. Like
the e2e suites, a pass replays from cache while the repo, `bun.lock` and the environment
variables listed in the project's `moon.yml` stay the same.

The [built artifact checks](../AGENTS.md#built-artifact-checks) list the triggers and commands.

`web:smoke` (`SMOKE_BASE_URL` and the smoke account's token in the env) is smoke proper: it reads a deployed
server, after every deploy of pixelslash.dev and of a self-host ([web README](../apps/web/README.md)), and is never cached.
`web:test-local-build` runs in CI's `web` job. Each of its tests seeds its own synthetic (`is_smoke`)
org. One proves that uploads leave `usageCounts` unchanged. The job runs these checks on local data.

## Test resources and the benchmark guard

Use this section when adding a test, adjusting diff parallelism, or diagnosing a cached
benchmark result.

**/tmp is a quota'd tmpfs; do not fill it.** A full /tmp fails unrelated tests with
`Disk quota exceeded` / `SQLITE_IOERR`. One rule keeps it empty:

- Every project's test run goes through `scripts/test-tmp-scope.ts` (a Vitest and
  Playwright `globalSetup`): `TMPDIR` is a fresh dir for the run and is removed after it,
  so anything a test or the code under it leaves in the temp dir goes with the run. A test
  that makes its own temp dir still removes it in `afterAll`/`finally`; a new project's
  `vitest.config.ts` must list the same `globalSetup`. Check a new test with
  `ls -A /tmp | sort` before and after `bun run test -- --force`.

`PIXELSLASH_DIFF_CORES` ([CLI environment variables](cli.md#environment-variables)) caps how many pixel diffs the engine
runs at once, each in a Bun `Worker` (`packages/engine/src/diff-pool.ts`). The gate's own test runs read
it too, so a shared machine can set it (for example `PIXELSLASH_DIFF_CORES=4`) to leave cores to everything
else; unset, it takes capture's default. It does not touch the capture's `concurrency`.

The bench regression guard is part of `test`: `bench:test` depends on `bench:check`
(`bun bench/src/check.ts`, no VM, no browser), which fails when a score is worse than the
committed `bench/results/*.json`. The check is cacheable; its inputs are `bench/src`, the
committed corpora, `bench/results/*.json` and the engine's diff sources. See the
[regression guard](../bench/README.md#the-regression-guard) for the full input list and
the baseline update procedure.

## Generated files

Use this section when adding or changing a generator or resolving a format failure in generated output.

Use `bun run format` to fix formatting in source files.
**Generated files are not formatted.** `oxfmt` rewrites what it is given, so anything a tool
writes must be excluded in `.oxfmtrc.json`'s `ignorePatterns` rather than hand-formatted: the
capability page (`docs/capabilities/*.html`), the bench fixtures, results and Argos cache, the
route tree, `worker-configuration.d.ts` and the drizzle migrations. They are already listed:
add a pattern when a new generator appears, or `format:check` will fail on a file whose content
the next run of its generator overwrites. Sources (`data.json`, `build.py`, `bench/src`,
`scripts`) are formatted normally: a generated file is ignored, its input is not. `**/*.md` is
ignored too, so prose is never reflowed by a formatter.

## Web database and storage

Use this section when changing the web schema, queries or blob storage.

The schema lives in [`apps/web/src/db/schema.ts`](../apps/web/src/db/schema.ts).
Run `(cd apps/web && bun run db:generate)` to write the next additive migration to
`apps/web/drizzle/`. Queries go through `apps/web/src/db/*` and take a `Db`.
Blobs go through `orgBlobs` in [`apps/web/src/storage/blobs.ts`](../apps/web/src/storage/blobs.ts).
These interfaces let the Docker self-host swap both backends.

## Site images bot

Use this section when changing site image inputs or investigating a site images pull request.

**The site images bot** ([workflow](../.github/workflows/site-images.yml)) runs `bun scripts/site-images/site-images.ts` on
`main` when the engine, the CLI, the review app (`apps/web/src`, whose compare view `report.png` shows), the
hero page (`scripts/site-images/page.html`), `fixtures/pages` or those scripts change. When an image really
changed it force-pushes `bot/site-images` and opens (or updates) a pull request titled `chore(site): regenerate
the site images`, which may change only `apps/site/public/hero/*.png`, `apps/site/public/report.png`,
`apps/site/src/content/hero.json` and `apps/site/src/content/report.json`. It acts with the `SITE_IMAGES_TOKEN`
secret, so `gate` runs on that pull request like any other, and it merges itself on green
(`gh pr merge --auto`). With no change it ends green, opens nothing and closes a bot pull request an
earlier run left open, whose images `main` no longer needs.

## Inspect worktree commits

Use this section when comparing the commit messages from several worktrees.

Scan several worktrees without opening a diff:

```bash
git log --format='%s%n%b' main..<branch>
```
