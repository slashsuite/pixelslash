# PixelSlash facts

Checked against main at 1f39a9e3 on 2027-01-02.

## What it is
PixelSlash shows what changed on a web page between two versions of it, Main and Branch, as a report you open in a browser, and can send those shots to a review app where a person accepts or rejects each change. It is in alpha, and the command line tool is at version 0.11.1.

## Today
- `local-walkthrough`: records Main and Branch in Chromium and compares named PNG checkpoints locally. Video between checkpoints is for human review.
- `compare-two-pngs`: compares two PNG shots, Main and Branch, and writes a `report.html` that shows what changed; this needs no browser.
- `compare-two-urls`: shoots two URLs that are already running, with Playwright's Chromium headless shell, and compares them; it does not start a dev server.
- `waits-for-page-to-settle`: before each shot it waits for fonts, images (loaded and decoded), the network, two animation frames and an idle main thread, and fails at a timeout rather than shooting early or hanging.
- `perceptual-diff`: tells anti-aliasing, faint noise and sub-pixel shifts apart from a real change, and reports changed regions, not only a pixel count.
- `moved-blocks`: a block that moved by whole pixels with its content intact is reported as one `moved` region ("moved down 4 px, content identical") with the move and its source box, and only what really changed is counted and painted; a shot whose only difference is a move is still changed.
- `wasm-diff-engine`: the diff runs in a Rust crate compiled to WebAssembly, the same module in the command line tool and in the review app; there is no JavaScript fallback.
- `size-change-overlap-only`: when the two shots differ in size, it diffs only the overlapping area and states both sizes.
- `many-pages`: compares a list of paths in one run (`--routes`), and compares two folders of shots (`compare`).
- `pinned-capture-image`: `pixelslash capture` shoots every route in a config inside a pinned container image and records what rendered each shot.
- `capture-actions`: a route or story can click, hover and type on its settled page before the shot, and advance the paused page clock by a set number of milliseconds, so a menu or a delayed panel is shot the same way every time.
- `storybook-stories`: shoots every story of a running Storybook 7 or later from its index, with no route list. For a direct HTTP 404 on a generated story iframe, capture retries after 250 ms and 750 ms if the navigation timeout allows.
- `storybook-bundle-render`: `pixelslash upload --bundle DIR` sends a static Storybook build instead of shots, and a self-hosted review app with its renderer turned on shoots every story in headless Chromium, with the same viewports, themes and parameters as a client capture; the hosted review app does not render bundles yet, so there the CLI is told to capture on the client.
- `browser-choice`: a capture config can name Chromium, Firefox or WebKit; only Chromium is tested in a real browser.
- `playwright-helper`: `@slashsuite/pixelslash-playwright` takes shots from your own Playwright tests, in Chromium only.
- `native-screenshots`: takes Android and iOS shots (from Maestro or any tool that writes PNGs) and pairs them with web shots of the same name and theme.
- `ignore-and-redact`: an area can be left out of the diff and still shown, or painted over before the PNG is written.
- `design-system-judge`: optionally checks each shot against your design system's component images with a local vision model (mlx or ollama); with no judge installed it prints `skip: no judge` and reports no violations.
- `accessibility-checks`: optionally runs axe-core on each page and lists the WCAG A and AA violations that are new on Branch; this never changes the exit code.
- `flaky-shot-detection`: re-shoots each changed shot and flags it as flaky when the shots disagree; `pixelslash flake` reproduces one locally and names the cause.
- `dev-mode`: `pixelslash dev` re-shoots a page or component on every save and compares it with the previous one, uploading nothing.
- `mcp-server`: `pixelslash mcp` is an MCP server, so a coding agent can read builds and changed shots and accept or reject a change.
- `init`: `pixelslash init` writes a `pixelslash.config.ts` from a few questions.
- `exit-codes`: exit codes are a fixed contract for CI ([the table](docs/cli.md#exit-codes-and-the-failed-line)): a compare run exits 0 when it finishes, whatever changed in pixels, 1 on new design-system violations on Branch or when the run failed, 2 on a usage error and 7 on a crash, never 1.
- `local-unless-upload`: shots leave the machine only through `pixelslash upload` or `--upload`, and then only to the server you name.
- `upload-to-review-app`: `pixelslash upload` sends shots to a PixelSlash review app, which diffs them against the default branch and holds the build for a person to accept or reject each change; during a long upload it prints its progress on stderr every 15 seconds.
- `reuse-passed-build`: after a merge, `pixelslash upload --reuse COMMIT` makes the default branch's build from the pull request's build that already passed, when both commits hold the same files, so no web shot is captured or sent again; it refuses native shots.
- `review-app-keyboard`: in the review app, `j` and `k` move through a build, `a` accepts and `r` rejects.
- `github-status-and-comment`: the review app posts a commit status on GitHub and keeps one comment per pull request; it does not react to anything on GitHub.
- `block-ci-on-review`: `pixelslash status --wait` makes a CI job wait until a person has decided.
- `subprojects`: one project can hold subprojects (end-to-end shots, stories) with their own builds and review, and one GitHub status for them all.
- `combined-subproject-review`: one page reviews every change on a commit across a project and all its subprojects, and the pull request gets one comment for the group; accepting change after change walks on through every subproject of the commit, and the counter counts them all.
- `server-ai-explanations`: a project can name its own OpenAI-compatible model; the review app then sends it crops of the changed regions only, never a whole shot, to explain each change.
- `retention-windows`: the review app can delete pull request builds, and default-branch builds, past a window of days you set for each (the pull request window can also be set per org by its plan), and images no shot names any more; both windows are off unless set, it never deletes a project's newest default-branch build or a test's current accepted shot, and it deletes nothing until told to.
- `database-size-alert`: past 70% of the 10 GB database cap the review app logs a warning every hour, marks the size on its admin page and, with a webhook URL set, posts once a day; it deletes nothing.
- `org-owner-role`: an organization's members are owners or members; only an owner removes a member, changes a role, issues or revokes an org token and sets the org's AI model, any member invites and can leave, and an organization always keeps at least one owner.
- `org-create`: with a personal token, `pixelslash org create NAME` creates an organization you own or returns the id of the single matching organization you own among your live memberships. Pass that id to `pixelslash project create NAME --org ID`.
- `org-export`: an owner can download an organization's projects, builds, review decisions, flaky shots and review settings as one JSON file, from the organizations page or `GET /api/v1/orgs/:id/export` with a personal token; the file holds no images.
- `plan-limits`: the review app can hold each organization to a plan's limits on builds a day, changed shots a month and shots per build, and refuses an upload over one with a message that says which limit and when it resets; plans are off unless the server's operator defines them.
- `api-v1`: the review app has an HTTP API under `/api/v1`, which may still change while PixelSlash is in alpha.
- `price`: the CLI, self-hosting and the hosted review app at pixelslash.dev cost nothing today, and no feature sits behind a paid plan.

## Planned
- `paid-hosting`: paid hosting of the review app is planned, with no date.

## Licence
- `licence`: Elastic-2.0, the Elastic License 2.0: anyone may read the source, run it, self-host it and change it, but not offer it to others as a hosted service.

## Where it runs
- `npm-cli`: the command line tool installs from npm as `@slashsuite/pixelslash` and runs on Bun, not Node.
- `npm-playwright-helper`: the Playwright helper installs from npm as `@slashsuite/pixelslash-playwright` and runs on Node.
- `capture-image`: the capture image is published as `ghcr.io/slashsuite/pixelslash-capture`, one tag per release.
- `from-source`: from a clone of the repository with Bun: `bun install`, then `bun run pixelslash`.
- `hosted-review-app`: pixelslash.dev is the sole managed instance of the review app and runs on Cloudflare Workers, with sign-in by GitHub or Google, under terms of service, a privacy policy and a data processing agreement that the app links to.
- `self-host-cloudflare`: the review app runs on your own Cloudflare account (Workers, D1, R2), following `apps/web/SELF-HOST.md`.
- `self-host-docker`: the review app runs in Docker, one image and one volume with `docker compose up` in `docker/self-host/`, with no Cloudflare account.
- `self-host-sign-in-allowlist`: a self-hosted review app can limit sign-in to a list of GitHub logins (`PIXELSLASH_ALLOWED_GITHUB_LOGINS`) and, in Docker, signs in behind a proxy that ends TLS at the URL in `PIXELSLASH_PUBLIC_URL`.
- `docs-site`: the documentation is at slashslash.build/pixelslash/docs.
