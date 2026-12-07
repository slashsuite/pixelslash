# GitHub Actions

Capture the base branch and the pull request in the pinned image, compare them, keep the report as an artifact, and fail the job when anything differs.

**Tested on** GitHub Actions, on an `ubuntu-24.04` runner, on 2026-11-04, on a private repository, with an older image and gate script. The logs below are not from GitHub: on 2026-12-03 the same steps, as plain shell ([Any other CI](any-ci.md)'s `ci/visual-check.sh`), ran with the 0.11.0 image in a Linux container on a local network, once on an unchanged page and once on a changed one (see "What it prints"). The gate's `not compared` count is newer: the gate script ran with it on 2026-12-07 on a desktop machine, with the CLI in place of the image, for exits 0, 1, 2 and 7.

## The gate, first

A pixel-only run exits 0, changed or not. Exit 1 has two meanings: new design-system violations on Branch, from a run with `--ds` and a judge, or a run that failed, such as a capture whose server is down. Either one fails the job. So `compare` will not fail a job because pixels moved, and there are two ways to make a gate:

- **Without a server: a script over `compare --json`.** `compare --json` prints the run's counts as JSON. The script below reads them and exits 1 unless changed, new and removed are all 0, and passes `compare`'s own exit code through. Any difference fails the job, wanted or not, and someone reads the report. This page sets up this gate.
- **On review: a server.** On a server you run yourself ([self-hosting](../../apps/web/SELF-HOST.md)), `pixelslash upload --wait`, or `status --wait` on its own, holds the job until a person has decided, and exits with one of the codes below. See [Run a review server](review-server.md).

The exits of `upload --wait` and `status --wait` ([every code](../cli.md#signing-in-and-reading-builds)):

| Code | Meaning |
| --- | --- |
| 0 | Every changed shot accepted, or nothing changed. |
| 1 | `upload --wait` only: the upload failed, so nothing was waited on. |
| 2 | A usage error: a bad flag, no server, not logged in. |
| 3 | The server did not give what was asked: a server error, a build that `errored`, or no build at the commit or branch. |
| 4 | A reviewer rejected a shot. |
| 5 | The build still waits for processing or review when `--timeout` runs out. |
| 7 | A bug in PixelSlash: escalate, do not retry. |

## The files

The repository has a static page in `site/`. Yours has an app.

`pixelslash.config.ts`. A config has one `baseUrl`, and the job captures two servers, so it comes from the environment:

```ts
export default {
  baseUrl: process.env.BASE_URL ?? "http://localhost:4101",
  routes: ["/"],
  variants: [{ viewport: { width: 1280, height: 720 }, theme: "light" }],
};
```

`ci/visual-gate.sh`, the gate. It takes the compare command as its arguments:

```sh
#!/bin/sh
# Usage: visual-gate.sh COMPARE_COMMAND...   (the command, ending at its --out DIR)
# Runs it with --json and exits 0 only when nothing is changed, new or removed.
# compare's own exit code passes through: 2 for a bad dir, 7 for a shot it could not diff.
# Needs jq.
json=$("$@" --json)
code=$?
# No JSON means compare stopped before its report: its own error is on stderr.
[ -z "$json" ] || printf '%s\n' "$json" | jq -r '"visual gate: \(.counts.changed) changed, \(.counts.unchanged) unchanged, \(.counts.new) new, \(.counts.removed) removed, \(.counts.notCompared) not compared", "report: \(.report)"'
[ "$code" -eq 0 ] || exit "$code"
printf '%s\n' "$json" | jq -e '.counts.changed + .counts.new + .counts.removed == 0' >/dev/null && exit 0
echo "visual gate: differences found, read the report" >&2
exit 1
```

`.github/workflows/visual.yml`:

```yaml
name: Visual check

on:
  pull_request:
  workflow_dispatch:

env:
  IMAGE: ghcr.io/slashsuite/pixelslash-capture@sha256:e4bf2a1bfe9b401fe4a730d6dfa73d6f3262a57d57bd27fd8d513a1676026ed4

jobs:
  visual:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # the base branch has to be there to capture it

      - name: Pull the pinned capture image
        run: |
          docker pull "$IMAGE"
          echo "DIGEST=$(docker inspect --format '{{index .RepoDigests 0}}' "$IMAGE")" >> "$GITHUB_ENV"

      - name: Serve the base branch and this branch
        run: |
          git worktree add --detach .base "origin/${GITHUB_BASE_REF:-main}"
          python3 -m http.server 4101 --directory .base/site >/dev/null 2>&1 &
          python3 -m http.server 4102 --directory site >/dev/null 2>&1 &
          sleep 1

      - name: Capture the base branch
        run: |
          docker run --rm --network host -v "$PWD:/work" \
            -e BASE_URL=http://localhost:4101 -e PIXELSLASH_IMAGE_DIGEST="$DIGEST" \
            "$IMAGE" capture --out snapshots/main

      - name: Capture this branch
        run: |
          docker run --rm --network host -v "$PWD:/work" \
            -e BASE_URL=http://localhost:4102 -e PIXELSLASH_IMAGE_DIGEST="$DIGEST" \
            "$IMAGE" capture --out snapshots/branch

      - name: Compare, and fail on a difference
        run: |
          sh ci/visual-gate.sh docker run --rm -v "$PWD:/work" "$IMAGE" \
            compare snapshots/main snapshots/branch --out pixelslash-report

      - name: Keep the report
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: pixelslash-report
          path: pixelslash-report
```

Four things in it matter:

- `fetch-depth: 0`: the default checkout has one commit, and the job needs the base branch.
- The image is named by digest, not by tag, so a job cannot change what renders it without a commit. See [Pin versions in CI](pin-versions.md).
- `--network host` lets the container reach the servers on the runner's `localhost`.
- `if: always()` keeps the report when the gate fails, which is when you want it.

The two `python3` lines stand for "start your app": put your own start command in their place, one server per version. The image is the whole CLI, and the gate's `jq` is already on GitHub's Ubuntu runners, so the runner installs nothing else.

## What it prints

Each capture step (the run also printed a `concurrency:` line first, because the container it ran in was busy; a runner with free cores does not):

```text
pixelslash: 1 snapshots
timing: 1 shot, capture 0.6s, total 1.0s
fingerprint: {"image":"ghcr.io/slashsuite/pixelslash-capture@sha256:e4bf2a1bfe9b401fe4a730d6dfa73d6f3262a57d57bd27fd8d513a1676026ed4","browser":"chromium 159.0.8154.6","fonts":"sha256:b94a854b9906469b346d4f39cae49b20342e1abc9501e597fed6b1c44d5a0bbb"}
manifest: /work/snapshots/main/manifest.json
```

The compare step, with nothing different, passes: the gate prints the counts and the report's path, and exits 0.

```text
timing: 1 shot, diff 0.0s, total 0.0s
visual gate: 0 changed, 1 unchanged, 0 new, 0 removed, 0 not compared
report: /work/pixelslash-report/index.html
```

On a pull request that turned a button green, the same step fails, and the gate adds `visual gate: differences found, read the report` to the end:

```text
timing: 1 shot, diff 0.2s, total 0.2s
visual gate: 1 changed, 0 unchanged, 0 new, 0 removed, 0 not compared
report: /work/pixelslash-report/index.html
visual gate: differences found, read the report
```

The job exits 1. These logs are what a passing run and a failing run print, with `0 not compared` added to the gate's line, from the 2026-12-03 run with the 0.11.0 image in a Linux container, not from a GitHub Actions run: the same capture and compare steps, as plain shell, on a static page whose button was blue on both sides and then green on the branch. The report path is the one inside the container; the report is in the artifact.

## Read the report

Open the run's page, download `pixelslash-report` from its artifacts, unzip it, and open `index.html`:

![The report from the artifact: index, one changed shot](../../apps/site/public/docs-images/ci-index.png)

![The changed shot's report, with the button on Main and on Branch](../../apps/site/public/docs-images/ci-report.png)

The count differs from the same change on another machine, because this image's fonts are not that machine's fonts. That is what the image is for: the same count on every run.

## Next

- The same run as a plain script: [Any other CI](any-ci.md).
- Make the job wait for a person's yes: [Run a review server](review-server.md).
