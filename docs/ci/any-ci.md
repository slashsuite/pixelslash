# Any other CI

Everything the other pages do is plain shell: two scripts, git, docker and a place to keep a folder. If your CI can run those, this is the setup.

**Tested as** one `run:` step of a GitHub Actions job, on an `ubuntu-24.04` runner, on 2026-11-05. Not on any other CI. The gate script then read `compare`'s summary line. On 2026-12-03 both scripts ran with the 0.11.0 image in a Linux container on a local network, not on a CI service: an unchanged page exited 0, a changed button exited 1, and a missing directory exited 2. The gate's `not compared` count is newer: the gate script ran with it on 2026-12-07 on a desktop machine, with the CLI in place of the image, for exits 0, 1, 2 and 7.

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

## What the job needs

- **Docker on the machine that has the checkout**, able to use the host network, since the script mounts `$PWD` and the container reaches the servers on `localhost`. A workspace that stays between jobs can end up with files the next job cannot clean: see [root-owned files](jenkins.md#root-owned-files).
- **Full git history**, or at least the base branch, since the script checks it out to capture it. Shallow clones are a common default: turn them off.
- **`jq`**, which the gate script reads `compare --json` with.
- **A way to keep `pixelslash-report/`** after a failed step, which is when you want it.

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

`ci/visual-check.sh`, the whole job as plain shell:

```sh
#!/bin/sh
# Capture the base branch and this checkout in the pinned image, compare, gate.
# Needs: git with full history, docker that can use the host network, python3, jq.
set -eu

IMAGE="ghcr.io/slashsuite/pixelslash-capture@sha256:e4bf2a1bfe9b401fe4a730d6dfa73d6f3262a57d57bd27fd8d513a1676026ed4"
BASE_REF="${BASE_REF:-origin/main}"

docker pull "$IMAGE"
DIGEST=$(docker inspect --format '{{index .RepoDigests 0}}' "$IMAGE")

pixelslash() {
  docker run --rm --network host -v "$PWD:/work" \
    -e BASE_URL -e PIXELSLASH_IMAGE_DIGEST="$DIGEST" "$IMAGE" "$@"
}

# Serve both versions. A real app starts its own server here.
git worktree add --detach .base "$BASE_REF"
python3 -m http.server 4101 --directory .base/site >/dev/null 2>&1 &
main_server=$!
python3 -m http.server 4102 --directory site >/dev/null 2>&1 &
branch_server=$!
trap 'kill "$main_server" "$branch_server"; git worktree remove --force .base' EXIT
sleep 1

export BASE_URL=http://localhost:4101
pixelslash capture --out snapshots/main
export BASE_URL=http://localhost:4102
pixelslash capture --out snapshots/branch

sh ci/visual-gate.sh docker run --rm -v "$PWD:/work" "$IMAGE" \
  compare snapshots/main snapshots/branch --out pixelslash-report
```

The two `python3` lines stand for "start your app": `site/` is a static page here. Put your own start command in their place, one server per version. The image is the whole CLI, so the gate's `jq` is all else the machine needs, and its digest is what keeps two runs comparable: see [Pin versions in CI](pin-versions.md).

## Run it

```bash
git fetch origin main:refs/remotes/origin/main
BASE_REF=origin/main sh ci/visual-check.sh
```

`BASE_REF` defaults to `origin/main`. Set it to whatever your CI calls the branch being merged into.

## What a failing run prints

A pull request that turned a button green ends like this. The gate's lines are from a run of `ci/visual-check.sh` with the 0.11.0 image on 2026-12-03, with `0 not compared` added and the report path as it is inside the image:

```text
timing: 1 shot, diff 0.2s, total 0.2s
visual gate: 1 changed, 0 unchanged, 0 new, 0 removed, 0 not compared
report: /work/pixelslash-report/index.html
visual gate: differences found, read the report
```

The job exits 1. With nothing different, the gate prints `visual gate: 0 changed, 1 unchanged, 0 new, 0 removed, 0 not compared` and the report's path, and the job exits 0. If `compare` itself fails, its own code comes through: 2 for a bad directory, with `compare`'s own error and no counts, and 7 when a shot could not be diffed, with the counts and the report's path.

## Without docker

The pinned image is what makes two runs comparable across machines. If you cannot run it, install the CLI and capture with the machine's own browser, with both sides on one machine:

```bash
npm i -D @slashsuite/pixelslash
npx pixelslash install-browser
BASE_URL=http://localhost:4101 npx pixelslash capture --out snapshots/main
BASE_URL=http://localhost:4102 npx pixelslash capture --out snapshots/branch
sh ci/visual-gate.sh npx pixelslash compare snapshots/main snapshots/branch --out pixelslash-report
```

The fingerprint then says `bare`, and the runner needs [Bun](https://bun.sh). These commands ran on a desktop machine, not in a CI job.

## Next

- A run with its report: [GitHub Actions](github-actions.md).
- Make the job wait for a person's yes: [Run a review server](review-server.md).
