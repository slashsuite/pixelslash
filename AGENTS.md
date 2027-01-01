# PixelSlash

[docs/cli.md](docs/cli.md) defines the CLI contract.

## The gate

Run [gate.json](gate.json) in order from the worktree root with its environment settings, including both locked Cargo Deny checks. Keep lint rules enabled. The test step checks the committed WASM rebuild and runs the accuracy guard (`bench:check`). Commit a new `bench/results/<date>.json` for intentional score changes.

| When | Read |
| --- | --- |
| Fresh worktree, dependency changes or gate prerequisites | [Workspace and dependencies](docs/contributor-reference.md#workspace-and-dependencies) |
| Single-project runs or Moon troubleshooting | [Moon tasks and the local cache](docs/contributor-reference.md#moon-tasks-and-the-local-cache) |
| npm advisories | [npm advisory checks](docs/contributor-reference.md#npm-advisory-checks) |
| New tests, built artifact troubleshooting or deployed smoke | [Test layers](docs/contributor-reference.md#test-layers) |
| New tests, diff worker limits or benchmark cache results | [Test resources and the benchmark guard](docs/contributor-reference.md#test-resources-and-the-benchmark-guard) |
| Generators or generated formatting | [Generated files](docs/contributor-reference.md#generated-files) |
| Schema, queries or blobs | [Web database and storage](docs/contributor-reference.md#web-database-and-storage). Keep migrations additive. |
| Site image inputs or bot PRs | [Site images bot](docs/contributor-reference.md#site-images-bot) |
| Comparing worktree commits | [Inspect worktree commits](docs/contributor-reference.md#inspect-worktree-commits) |

### The remote cache

For cache warnings or access changes, use [the remote cache rules](docs/contributor-reference.md#the-remote-cache). Only main CI writes. Use the read token for authorized reads and the local cache when unauthenticated.

### Web gate

For paths matched by the [CI web filter](.github/workflows/ci.yml), including imports, run:

```bash
bunx moon run web:build
bunx moon run web:test-e2e
(cd apps/web && bun run test:e2e:dev -- e2e/review.spec.ts)
(cd apps/web && env -u CLOUDFLARE_ENV bunx wrangler deploy --config dist/server/wrangler.json --dry-run --outdir /tmp/ps-web-dry)
(cd apps/web && CLOUDFLARE_ENV=production bun run build && bun run check:production && env -u CLOUDFLARE_ENV bunx wrangler deploy --config dist/server/wrangler.json --name pixelslash-web-production --var SENTRY_RELEASE:"$(git rev-parse --short HEAD)" --dry-run --outdir "${TMPDIR:-/tmp}/ps-web-dry-production")
```

### Built artifact checks

For CLI bundle (including `scripts/build-cli.ts` dependencies), web build, upload API or `apps/web/src/db/synthetic.ts` changes, run both:

```bash
bunx moon run cli:test-built
bunx moon run web:test-local-build
```

Verify deployed smoke after each pixelslash.dev release. If you operate an independent self-host, run [deployed smoke](docs/contributor-reference.md#test-layers) after updating it. For capture, diff or report changes, run a real comparison and open and inspect its `report.html`.

## Flaky tests come first

File flakes immediately with failing output and run. Finish work in flight and fix the reproduced cause before starting new work. No retries as fixes, longer timeouts, skips or quarantines. Rerun PRs whose only failure is the known flake, but merge past it only with maintainer approval for that PR.

## Landing and release

- Rebase on `origin/main`, run the gate, push and open a PR using the commit body. Stage paths explicitly. Never use `git commit -am` or commit directly to main. The maintainer approves and squash-merges green rebased heads.
- Use Conventional Commits for commits, PR titles and squash subjects. Scope by area. Use `feat`, `fix` or `perf` for user-facing changes that belong in the changelog. Put GitHub issue numbers at the end when cited. Keep private IDs out of new branches, commits and PRs. No `Co-Authored-By` trailers or AI attribution in commits or PRs. Mark CLI contract or upload API breaks with `!` or a `BREAKING CHANGE:` footer, subject to invariant 7.
- Require the PixelSlash PR check to pass before merge unless the PR says why no shot can change. The [visual job](.github/workflows/ci.yml) captures synthetic data only. Outside the web filter, record a skipped build without changing the baseline. Forks without the upload secret skip.
- Use `chore(release): @slashsuite/pixelslash <version>` for release commits. Prepare CLI versions, lockfile and changelog with `bun run release:prepare`. Use the [release workflow](.github/workflows/release.yml) on `v*` tags to publish.
- Cloudflare serves the sole managed instance at pixelslash.dev. Main pushes trigger [production Deploy](.github/workflows/deploy.yml) automatically. Verify that the live build commit matches the deployed revision and that smoke passed, as described in the [web README](apps/web/README.md#deploy-to-cloudflare-pixelslashdev). The [self-host guide](apps/web/SELF-HOST.md) is for independent operators.

## Public repo constraints

Use literal GitHub-hosted runner names only. In workflows, allow only `push`, `pull_request`, `workflow_dispatch`, `workflow_call` and `schedule` (main only). Do not log data or links to it. Keep secrets, home paths, LAN addresses, private ticket details and commercial plans out of public artifacts. Restore D1 into a new database, never over production. Benchmark competitors through their public interfaces. Do not copy, adapt or vendor their code.

### Files another site reads by path

Coordinate consumer changes before moving, renaming or deleting these slashslash.build inputs:

- `apps/web/github-app/manifest.json`, `apps/web/SELF-HOST.md`
- Under `apps/site/public/`: `favicon.svg`, `fonts/inter-latin-wght-normal.woff2`, `fonts/OFL.txt`, `hero/main.png`, `hero/branch.png`, `report.png`, `docs-images/*.png`
- `apps/site/src/content/hero.json`, `apps/site/src/content/report.json`
- `FACTS.md`, `SECURITY.md`, and files under `docs/` (including `docs/capabilities/data.json`)

## Facts, capabilities and performance

- For changes to product behaviour, hosting or licence, update [FACTS.md](FACTS.md) in the same PR. Preserve its headings and IDs. Remove obsolete facts or move them to Planned. Never reuse an ID. Update “Checked against” with the short `origin/main` SHA and date.
- For capability changes, update `v` and `note` in `docs/capabilities/data.json`, clear completed plans, run `python3 docs/capabilities/build.py` and commit the data and generated matrix with the implementation. Leave the cell's `commit` for a follow-up that records the squash SHA and regenerates. Verify our column against `ours_commit`. Before pricing or positioning decisions, refresh competitor notes and fetch dates from their docs. Use `?` for undocumented values, keep `behind` computed, and omit rows unsupported by every tool.
- Run speed measurements only on request. Reserve resources only for timings. Interleave base and head on one machine in the same run. Use the [dedicated reservation](bench/README.md#a-quiet-machine-benchperf------env-dedicated) for all timings, with `--env dedicated --impl` where supported and otherwise run under a script that starts `sudo -n /usr/local/sbin/pixelslash-bench-reserve on --pid $$` and traps `sudo -n /usr/local/sbin/pixelslash-bench-reserve off` on exit. If reservation fails, stop. Never time in the gate, on landing, on a timer or on shared resources. Update `bench/PERF.md` in the same commit with the dedicated run, lever and any new best. Compare only results from the same run.

## Repo invariants

1. Diff only the overlap for unequal shots, report both sizes and leave non-overlap unmarked. With no judge, print `skip: no judge` and invent no violations.
2. Wait for fonts, images, network idle, two frames and an idle main thread. The Playwright helper keeps `networkidle` and two frames. Fail at the timeout if the page never settles.
3. Exit 1 for new Branch violations or a failed run, 0 for a completed pixel-only run, and 7 for a crash.
4. Shots stay local unless `--upload` sends them to the configured server. Only the opted-in project's model, or the org's model when the project has none, may receive the baseline, branch and diff change-region crops with 16 px padding. Send only shot names, counts, region notes and the uploader's brief in the text summary. Send the brief only there. Never send whole shots to a model or pixels in other server-side calls. Read Figma and CI upload tokens from env or token files. Store model keys through project settings. Sentry uses `SENTRY_DSN` on server and browser and `PIXELSLASH_SENTRY_DSN` in the CLI. Without the relevant DSN, do not initialize it or send requests. Error reports contain message, stack, release and environment. Run errors and browser spans through `scrubEvent` to drop request bodies, cookies, query strings, auth headers, tokens and image/blob data. Attach no shots. Browser traces strip queries and fragments and propagate headers only same-origin.
5. Pair URLs (`--live` and `--local`) must already be running. A down URL fails. The pinned capture image may start the app with its configured command.
6. Figma dogfood is out of scope.
7. Keep `/api/v1` until V2. Alpha permits breaking changes without shims or deprecation. Mark client breaks with `!`. Keep every endpoint in both `ENDPOINTS` (`apps/web/src/api/handler.ts`) and the API table in [docs/cli.md](docs/cli.md).
8. Org data must cascade from `orgs` via `ON DELETE CASCADE` or have a justified guard allowlist entry. Write blobs under `orgs/<id>/` through `orgBlobs`. Owner deletion removes access immediately and erases data and blobs within a day regardless of `PIXELSLASH_RETENTION_DELETE`, which guards age-based retention only.
