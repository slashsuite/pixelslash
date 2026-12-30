# PixelSlash: repo conventions

A standalone Bun CLI for visual review: capture Main and Branch (Playwright, or
existing PNGs), pixel-diff them, write `report.html`, and optionally judge each
shot against a design system with a local vision model. The destination is a
Chromatic competitor that is not tied to Storybook. `docs/cli.md` is the CLI's
contract.

Extracted from omnibus on 2026-10-19 (ob 1418). History before that commit is
omnibus's.

This file is the operating agreement for contributors and agents working here:
the gate, the landing rule and the invariants. Keep it accurate.

## Tickets

`ob N` and `PS-N` are the maintainer's private ticket ids; new work cites GitHub issues.
Code comments and docs that carry one are explaining why a line exists; leave them as they are.

## The gate

**Files another site reads by path.** The slashslash.build site fetches these from this repo at a
pinned commit, and refreshes the pin when one of them changes on `main`:
`apps/web/github-app/manifest.json`, `apps/site/public/favicon.svg`,
`apps/site/public/fonts/inter-latin-wght-normal.woff2`, `apps/site/public/fonts/OFL.txt`,
`apps/site/public/hero/main.png`, `apps/site/public/hero/branch.png`, `apps/site/public/report.png`,
`apps/site/public/docs-images/*.png`, `apps/site/src/content/hero.json`,
`apps/site/src/content/report.json`, `docs/capabilities/data.json`, `FACTS.md`, `SECURITY.md`,
`apps/web/SELF-HOST.md` and the docs under `docs/`. `apps/site` is not a project any more (the old
docs site's code is gone): it holds only these files, kept at the paths that site reads. Changing their content is
fine; moving, renaming or deleting one breaks that site's next update, so do not, unless the change
says how the other side follows.

**Workflows stay safe for a public repo.** CI's `gate` job runs `bun scripts/check-workflows.ts
.github/workflows/*.yml` first: no job on a runner of our own (`runs-on` naming `self-hosted` or
`proxmox`, or an expression), and no trigger but `push`, `pull_request`, `workflow_dispatch`,
`workflow_call` and `schedule` (which runs only on `main`, so no fork can drive it).

Run the full gate from the worktree root. For a fresh worktree or a dependency change,
read [workspace and dependencies](docs/contributor-reference.md#workspace-and-dependencies)
for the project catalogue, install rules and test prerequisites.

```bash
bun scripts/check-workflows.ts .github/workflows/*.yml
bun install --frozen-lockfile
(cd engines/wasm && rustup toolchain install)   # once per machine
cargo deny --manifest-path engines/wasm/Cargo.toml --locked check
cargo deny --manifest-path engines/wasm/native/Cargo.toml --locked check
bun run typecheck
bun run lint
bun run format:check
bun run test
```

[`gate.json`](gate.json) mirrors the gate commands in [CI](.github/workflows/ci.yml) in the
same order. `scripts/test/gate-json.test.ts` checks that they agree. The gate also checks the
committed WASM rebuild and runs the benchmark regression guard. If a score moves on purpose,
commit a new `bench/results/<date>.json` with the change.
Lint rules are all errors. Fix the code and keep the rules enabled.

- To run one project or troubleshoot moon, read [moon tasks and the local cache](docs/contributor-reference.md#moon-tasks-and-the-local-cache).
- To check npm advisories with `bun run audit`, read [npm advisory checks](docs/contributor-reference.md#npm-advisory-checks).
- When adding a test or running deployed smoke, read [test layers](docs/contributor-reference.md#test-layers).
- When adding a test, adjusting diff worker limits or diagnosing benchmark cache results, read [test resources and the benchmark guard](docs/contributor-reference.md#test-resources-and-the-benchmark-guard).
- When adding a generator or formatting generated output, read [generated files](docs/contributor-reference.md#generated-files).
- When changing the schema, queries or blobs, read [web database and storage](docs/contributor-reference.md#web-database-and-storage).

### The remote cache

If moon reports a cache warning or you are changing cache access, see
[the remote cache](docs/contributor-reference.md#the-remote-cache) for access rules and the local fallback.

### Web gate

A change to `apps/web` also runs the web gate from the worktree root.
The [CI web filter](.github/workflows/ci.yml) also covers shared inputs, including packages the app imports.

```bash
bunx moon run web:build
bunx moon run web:test-e2e        # Playwright: a local build on a fresh local D1, GitHub stubbed
(cd apps/web && bun run test:e2e:dev -- e2e/review.spec.ts)   # the spec that makes the server diff, against `vite dev` (after the build run: same ports)
(cd apps/web && env -u CLOUDFLARE_ENV bunx wrangler deploy --config dist/server/wrangler.json --dry-run --outdir /tmp/ps-web-dry)
(cd apps/web && CLOUDFLARE_ENV=production bun run build && bun run check:production && env -u CLOUDFLARE_ENV bunx wrangler deploy --config dist/server/wrangler.json --name pixelslash-web-production --var SENTRY_RELEASE:"$(git rev-parse --short HEAD)" --dry-run --outdir "$TMPDIR/ps-web-dry-production")   # env.production, pixelslash.dev (PS-277)
```

### The visual job

The [`visual` job](.github/workflows/ci.yml) runs on every pull request and on pushes to
`main` covered by the CI web filter.
When the CI web filter matches, the job builds the review app, captures the eight dogfood shots (project, build, shot and commit review
pages, light and dark, over the synthetic seed in `apps/web/e2e/dogfood-seed.ts`, so no real data) and uploads them to
the hosted app at pixelslash.dev with the `PIXELSLASH_TOKEN` secret. A pull request outside the CI web filter
installs no browser and captures nothing: it records a skipped build (`pixelslash upload --skipped`, a passed build with no
shots that changes no baseline) on the same project, so every PR head gets a PixelSlash status. The PixelSlash check on a PR
is posted from that build, against main's. It is not yet a required check, and with no secret (a fork) both paths skip and pass.

### The site images bot

The [site images workflow](.github/workflows/site-images.yml) runs on `main` when its
input paths change. These include the engine and CLI sources, the review app, capture
fixtures and scripts. For the generated files and pull request behavior, read
[the site images bot](docs/contributor-reference.md#site-images-bot).

### Built artifact checks

Run both checks after a change to the CLI bundle (`scripts/build-cli.ts` or its dependencies), the web build,
the upload API, or the synthetic-org filter (`apps/web/src/db/synthetic.ts`).

```bash
bunx moon run cli:test-built        # integration: builds packages/cli/dist, then runs it as a child process
bunx moon run web:test-local-build   # integration: builds the web app, a fresh local D1 in .wrangler/local-build, drives /api/v1 and the CLI
```

Run deployed smoke after each deploy of pixelslash.dev or a self-host.
See [test layers](docs/contributor-reference.md#test-layers) for the smoke environment and built artifact setup.

### Real report inspection

Anything that changes capture, the diff or the report also gets a real run,
and the `report.html` it prints is opened and looked at: a green test run
does not render a report:

```bash
bunx playwright install chromium-headless-shell   # once per machine
bun run pixelslash -- --live-png <main.png> --local-png <branch.png> --out /tmp/ps-check
```

## Flaky tests come first

A flaky test (one that fails and then passes on the same code, here or in CI) is the project's highest
priority from the moment it is seen. It costs every PR and every run on `main` until it is gone, so it is
not left for later.

- File it at once, with the failing output and the run it came from, and fix it before any other work
  starts. Work already in flight finishes; nothing new is picked up ahead of it.
- Fixed means the cause is found from a reproduction and the test, or the code under it, is corrected. No
  retry, no bigger timeout, no skip or quarantine.
- Until the fix lands, a PR whose only failure is that known flake may be rerun. It is not merged past it
  without the maintainer's go for that PR.

## Commits: conventional, as in UISlash

Every commit is `<type>(<scope>): <subject>`, as in `fix(engine): diff only the overlap when sizes
differ`: branch commits, PR titles and the squash commit on `main` alike. The squash subject is what
`main`'s history and the changelog are read from, so the maintainer merges with `gh pr merge <pr> --squash --subject "…"`
when the PR title is not already in this form.

- **The scope is the area, never a ticket:** `cli`, `engine`, `playwright`, `web`, `site`, `bench`,
  `scripts`, `ci`, `release`, `deps`. A change across several areas takes the one it is mostly about;
  repo-wide docs and config may drop the scope (`docs: …`, `chore: …`).
- **Only a GitHub issue goes in the subject**, at the end, in parentheses: `feat(web): re-run
  errored shots (#12)`. The maintainer's private ids (`PS-N`, `ob N`) stay out of new branch names,
  commit messages, PR titles and PR bodies. GitHub appends the PR number on a squash; leave it.
- **The type is honest:** `feat`, `fix` and `perf` change what a user gets and belong in the
  changelog; `docs`, `test`, `chore`, `refactor`, `build`, `ci` and `style` do not. A `!` after the
  type (`feat(cli)!: …`), or a `BREAKING CHANGE:` footer, marks a break in the CLI contract
  (`docs/cli.md`: flags, stdout, exit codes) or in the upload API.
- A release is `chore(release): @slashsuite/pixelslash <version>`. `bun run release:prepare` makes its
  change: the version bump, `bun.lock` and the `CHANGELOG.md` entry, from the Conventional Commits that
  touch `packages/cli` since the last tag (`nx release`, no commit, tag or publish; `--dry-run` previews).
- No commit, PR title or PR body carries a `Co-Authored-By` or any other AI attribution line.

Older subjects on `main` carry a private ticket, as the scope (`feat(PS-289): …`, `feat(ob 1421): …`)
or at the end (`… (PS-395)`); leave them, and do not copy either form.

## Landing: through a pull request

The contributor rebases on `origin/main`, runs the gate in the worktree, pushes the branch
and opens a pull request with the commit body as its description. The maintainer approves
and squash-merges (`gh pr merge --squash --delete-branch`) after the gate is green on the rebased head.

- Do not merge a PR whose PixelSlash check is failing or pending (`gh pr checks <pr> --watch`),
  unless the PR changes nothing a shot can see and says so.
- After a change to `apps/web` or its imports lands, the maintainer deploys the merged
  revision from a clean checkout with `apps/web/deploy/ssh/release.sh`. See the
  [web deployment instructions](apps/web/README.md#run-it-on-the-proxmox-server) and
  [Cloudflare self-host guide](apps/web/SELF-HOST.md).

To compare commit messages across worktrees, see [inspect worktree commits](docs/contributor-reference.md#inspect-worktree-commits).

Never commit implementation straight to `main`. Never `git commit -am`: stage
new files explicitly or they are silently dropped.

## Facts file: `FACTS.md`

`FACTS.md`, beside the README, says what PixelSlash does today, what is planned, its licence and where it
runs, one fact per line with a stable id that the marketing sites cite. A PR that changes what the product
does, where it runs or its licence updates `FACTS.md` in the same PR and bumps its "Checked against" line
(`origin/main`'s short sha and the date). Keep its shape: the same headings in every product repo, so the
sites can parse it. A fact that stops being true is removed or moved to Planned; its id is never reused.

## Capability matrix: `docs/capabilities/`

`docs/capabilities/matrix.html` is the standing answer to "what does this do, against the field":
a capability table with our column and four public tools. `data.json` is the source; `build.py`
renders the page (no dependencies, `python3 docs/capabilities/build.py`); the HTML is committed so
it opens as `file://` without a build step.

**It is kept current as we go, not written once.** Two triggers:

- **A landing changes what we can do**: a new diff kind, a new flow step, an acceptance that no
  longer needs a human, a threshold that moves. That is the same commit: edit our row's `v` and
  `note` in `data.json`, clear its `plan` when the ticket lands, re-run `build.py`, commit the
  regenerated `matrix.html` with it. A row that says "open: ob N" after N has landed is a lie
  with a ticket number on it.

  Each of our cells also has a `commit`: the short sha of the squash on main that made its `v`
  and `note` true. A commit cannot name its own sha, so the change leaves `commit` alone and a
  follow-up commit after the squash, `docs(...): matrix rows name the <sha> land`, sets each
  changed row's `commit` to the squash's short sha and re-runs `build.py`. `build.py` stops on a
  sha `git` cannot resolve. A row whose value and note were already true in the public root
  names that root's sha (`2082085`).
  `audited` is the date our column was last read against `ours_commit`; `updated` is the
  competitors' fetch date.
- **A positioning or pricing decision is about to be made**: refresh the competitor columns
  (1422, 1425, 1426). Fetch each vendor's docs again, update `updated`, and keep the per-cell
  notes: they are what makes a `partial` arguable rather than a guess.

The honesty rules are the same as the report's:

1. Our column is read from the code at `ours_commit`. A `y` means it exists in the code and the
   gate exercises it where there is a test, never "we specified it". `build.py` refuses nothing,
   so this is on the author.
2. A competitor cell comes from a page actually fetched, with the date in `updated`. Not from
   memory, not generalised from another vendor. `?` means the docs did not say; it is never
   evidence of absence and never renders as a gap we can sell.
3. `behind` is computed, not curated: a row is behind when our value scores below the best
   competitor's. Do not hand-tune it to make the number smaller.
4. Do not add a row for something no tool has, to flatter the count. The page states plainly
   that nothing we have is unique; if that changes, it is because a landing changed it, and the
   landing updates the text.

## Speed record: `bench/PERF.md`

`bench/PERF.md` is the running record of the diff engine's speed work: the baseline, every lever
tried and its measured effect, and the current best per page. A ticket that runs `bench:perf` for
a change updates it **in the same commit**: a run-log entry with the table, the lever's row in
the levers table, and the dashboard if the best time moved. Only compare numbers from the same
run; never mix numbers from different runs into one percentage.

Speed runs are on demand only. Never add `bench:perf` to the gate, a land or a timer: a dev machine
is always busy with something else, so an unasked run gives noisy numbers. When one is asked for,
run base against head, interleaved, in one invocation, on one machine. The accuracy guard
(`bench:check`) is a different thing and stays in the gate.

Every speed measurement runs inside the dedicated reservation, never on the shared machine and never by
waiting for the load to drop. `bench:perf` takes it as a flag, `--env dedicated`, which needs `--impl`:
the default `--env none`, and a ref comparison, are shared runs. Any other timed command (`bench:native`,
a ref comparison, a capture at several worker counts, an upload timing) runs from one script that starts
with `sudo -n /usr/local/sbin/pixelslash-bench-reserve on --pid $$` (CPUs `4,5,10,11` and `4G` by
default) and traps `sudo -n /usr/local/sbin/pixelslash-bench-reserve off` on exit. A new `bench/PERF.md`
entry says `dedicated`. If the helper is not installed, or refuses the run, no measurement is taken and
none is recorded: never fall back to a shared run. The reservation squeezes everything else on the
machine and lapses after 30 minutes unless `renew` is run, so it is for timing runs only, never a repro
or a test loop. `bench/README.md` ("A quiet machine") has the details.

## Rivals are benchmarks

Do not copy, adapt or vendor code from an open-source competitor, even when its licence allows it.
Measure against a rival through its own public interface, as `bench` does with Argos, and beat it on
our own code. Do not offer "borrow their X" as an option.

## The repo is public

Every commit, branch and PR is published as soon as it is pushed. Keep secrets, LAN addresses, home
paths, ticket internals and commercial plans out of all of them. Prefer permissive or public-domain
dependencies. Actions logs are public too: a workflow step prints nothing that holds data or a link to it
(`check-workflows.ts` keeps `wrangler d1 export`, which prints a presigned link to the dump, off the log).

Agents never run `wrangler d1 time-travel restore` against the production database: it overwrites it in
place. A restore goes into a new database (`apps/web/README.md`, "Backups and restore").

## Repo invariants

1. **The report never claims more than was measured.** When shot sizes differ,
   only the overlapping rectangle is diffed and the report states both sizes;
   the non-overlap is not painted as changed. With no judge available the run
   prints `skip: no judge` and invents no violations.
2. **Capture waits for the page to settle** (fonts, images, no request in flight, two
   frames, an idle main thread; the Playwright helper keeps `networkidle` and two frames), bounded by the timeout: a page that never settles fails, it does
   not hang and it does not shoot early.
3. **Exit codes are a contract.** Exit 1 on NEW violations on Branch, or when the
   run itself failed (a capture, Figma, the dev lock, a refused upload); pixel-only
   runs that complete exit 0; a crash is 7, never 1. CI will read this.
4. **Local unless told to upload.** Without `--upload`, page shots never leave
   the machine. With it, they go only to the server the project is configured
   for (ours or self-hosted) and nowhere else. The one exception is opt-in per
   project: when a project's settings (or, for a project without its own, its
   org's) name an AI model (an OpenAI-compatible endpoint), the server sends
   that endpoint the three crops
   of each `change` region (baseline, branch and diff, cut to the region plus
   16 px) and, for the build summary, text only (shot names, counts, those
   region notes and the build's brief, the uploader's own words, when it has
   one). The brief goes to that one call and no other. It never sends a whole shot, and no other server-side call
   carries pixels. Tokens (Figma, CI upload) come from env or a token file,
   never git; a project's model key is entered in its settings and stored by
   the server. One more sink, and only when its DSN is set: **errors and browser performance traces, never
   shots, go to the Sentry project the DSN names** (`SENTRY_DSN` on the
   server and in the browser, `PIXELSLASH_SENTRY_DSN` for the CLI). An error
   report is a message, a stack, the release and the environment; every
   report and browser span passes `scrubEvent` (`packages/engine/src/sentry-scrub.ts`), which
   drops request bodies, cookies, query strings, auth headers, tokens and
   image or blob data, and nothing attaches a PNG. Browser tracing strips URL queries and
   fragments and propagates trace headers only to the same origin. With no DSN there is no
   SDK init and no outbound request. *Amended 2026-10-19: was "Local only";
   the hosted review app needs uploads. Amended 2026-10-23: the project's own
   model (ob 1473, 1668); a project without one uses its org's (ob 1789).
   Amended 2026-10-26: the error sink (PS-227). Amended 2026-10-27: the
   brief in the summary call (PS-232).*
5. **The local pair mode does not start a dev server.** `--live` / `--local`
   URLs must already be up; a down URL fails. *Amended 2026-10-19: the pinned
   capture image may start the app from a command named in its config.*
6. **Figma dogfood is out of scope** (decision #62). Do not reopen 770, 771,
   772, 773, 781, 782 or 783.
7. **`/api/v1` follows the project's stage** (decided 2026-10-22, amended
   2026-11-14). PixelSlash is in alpha, so `/api/v1` may change in any way,
   a rename or a removal included, with no shim, deprecation period or new
   version prefix: the path stays `/api/v1` until a real V2 release. A change
   that breaks a client is marked with `!` on its commit subject. Every
   endpoint is in `ENDPOINTS` (`apps/web/src/api/handler.ts`) and in the "API"
   table of `docs/cli.md`; a test fails when the two differ.
8. **Every piece of customer data is deletable per org by design.** A new
   table hangs off `orgs` by an ON DELETE CASCADE chain or joins the guard's
   allowlist with a reason. A new blob lives under `orgs/<id>/`. The guard test
   (`apps/web/src/db/org-data-guard.test.ts`) enforces both. An owner's delete
   takes the org out of PixelSlash at once, and its stored builds and blobs are
   erased in full within a day, whatever `PIXELSLASH_RETENTION_DELETE` says:
   that flag guards age-based retention only.
