# Pin versions in CI

A diff is only worth reading when the change came from your code. Pin what renders the shots, or a new browser or font in a later image will look like a change on every page.

**Tested** on 2026-12-03 with the 0.11.0 image: the image commands ran in a Linux container on a local network, not on a CI service. The CLI pin ran on a desktop machine.

## The CLI version

If the job runs the CLI from npm, pin the exact version:

```bash
npm i -D -E @slashsuite/pixelslash@0.11.0
```

`-E` writes `"@slashsuite/pixelslash": "0.11.0"` to `package.json`, with no `^`. Check what you got with `npm ls`:

```console
$ npm ls @slashsuite/pixelslash
my-site@1.0.0 …
└── @slashsuite/pixelslash@0.11.0
```

Read the version from there. `npx pixelslash --version` prints the engine's version, `pixelslash 0.1.0`, not the package's.

## The capture image digest

A tag can be moved. A digest cannot. Get the digest once, from the tag:

```bash
docker pull ghcr.io/slashsuite/pixelslash-capture:0.11.0
docker inspect --format '{{index .RepoDigests 0}}' ghcr.io/slashsuite/pixelslash-capture:0.11.0
```

```text
ghcr.io/slashsuite/pixelslash-capture@sha256:e4bf2a1bfe9b401fe4a730d6dfa73d6f3262a57d57bd27fd8d513a1676026ed4
```

Then name the image by that digest in your CI file. It only changes when you change it, in a commit. The image is for `linux/amd64`.

## `PIXELSLASH_IMAGE_DIGEST`

Each manifest has a fingerprint of what rendered it. The image does not know its own digest, so you pass it in. Without it:

```bash
IMAGE=ghcr.io/slashsuite/pixelslash-capture@sha256:e4bf2a1bfe9b401fe4a730d6dfa73d6f3262a57d57bd27fd8d513a1676026ed4
docker run --rm --network host -v "$PWD:/work" "$IMAGE" capture --out snapshots/no-digest
```

```text
fingerprint: {"image":"version:0.11.0","browser":"chromium 159.0.8154.6","fonts":"sha256:b94a854b9906469b346d4f39cae49b20342e1abc9501e597fed6b1c44d5a0bbb"}
```

With it:

```bash
docker run --rm --network host -v "$PWD:/work" -e PIXELSLASH_IMAGE_DIGEST="$IMAGE" "$IMAGE" capture --out snapshots/digest
```

```text
fingerprint: {"image":"ghcr.io/slashsuite/pixelslash-capture@sha256:e4bf2a1bfe9b401fe4a730d6dfa73d6f3262a57d57bd27fd8d513a1676026ed4","browser":"chromium 159.0.8154.6","fonts":"sha256:b94a854b9906469b346d4f39cae49b20342e1abc9501e597fed6b1c44d5a0bbb"}
```

Pass it on both sides. Two runs with different values do not match, even from the same image:

```bash
docker run --rm -v "$PWD:/work" "$IMAGE" compare snapshots/no-digest snapshots/digest --out report-mixed
```

```text
warning: index (chromium 1280x720): rendered by a different image; diffing anyway
timing: 1 shot, diff 0.0s, total 0.0s
pixelslash: 0 changed, 1 unchanged, 0 new, 0 removed
fingerprint: 1 differ (diffed anyway)
report: file:///work/report-mixed/index.html
```

The warning goes away when both sides carry the same fingerprint, which is what the [GitHub Actions](github-actions.md) job does. Shots taken outside the image say `bare` instead: see [what a bare fingerprint means](../tutorials/playwright.md#what-a-bare-fingerprint-means).

## Moving to a new image

A new image can render differently. Change the digest in its own commit, on a branch with no other change, and read what the job reports. What it shows is the image's doing, not your code's.
