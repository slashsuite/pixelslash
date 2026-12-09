## 0.11.1 (2026-12-09)

### 🚀 Features

- **cli:** print upload progress and phase timings ([#427](https://github.com/slashsuite/pixelslash/pull/427))

### 🩹 Fixes

- **web:** refuse a malformed plan save with a 400 and leave a scrolled shot page alone ([#429](https://github.com/slashsuite/pixelslash/pull/429))
- **web:** clear stale changed counts, survive a failed plans read and honour retry-after ([#428](https://github.com/slashsuite/pixelslash/pull/428))
- **cli:** retry a GET that Cloudflare's edge or the network dropped ([#417](https://github.com/slashsuite/pixelslash/pull/417))
- **web:** let a PUT take a held shot's key, and close test gaps in cli, engine and web ([#414](https://github.com/slashsuite/pixelslash/pull/414))

## 0.11.0 (2026-12-03)

### 🚀 Features

- **cli:** compare --json, and CLI docs agree with the CLI, Lost Pixel leaves the matrix, a tighter report image, cost and glossary ([#408](https://github.com/slashsuite/pixelslash/pull/408))

### 🩹 Fixes

- **cli:** read a subproject's flakes with --subproject ([#384](https://github.com/slashsuite/pixelslash/pull/384))
- **cli:** status --wait reads an errored build again before it ends ([#351](https://github.com/slashsuite/pixelslash/pull/351))
- **engine:** send a run id only when it follows the push ([#386](https://github.com/slashsuite/pixelslash/pull/386))
- **engine:** cap a capture advance at 60000 ms so it cannot hang a shot ([#373](https://github.com/slashsuite/pixelslash/pull/373))
- **engine:** retry a fresh-page shot that timed out under load alone instead of failing the build ([#361](https://github.com/slashsuite/pixelslash/pull/361))
- **engine:** wait for every image to decode before a shot, so an async-decoded image is not shot blank ([#360](https://github.com/slashsuite/pixelslash/pull/360))
- **engine:** keep finalising a large build while the server still has shots to measure ([#349](https://github.com/slashsuite/pixelslash/pull/349))

## [0.10.0] - 2026-11-27

### Added

- A route can list `actions` to run on its settled page before the shot: `{ click }`, `{ hover }`,
  `{ type, text }` and `{ advance: ms }`. `advance` moves the paused page clock by exactly that many ms,
  so a UI that opens on a click and shows a panel after a timer can be shot in either state and stays
  byte-stable. Stories take the same through `storybook.actions`, keyed by story id. An `advance`
  without `stabilise.timers` is a config error, and a failing action fails the shot and names itself
  (#340).

### Fixed

- In GitHub Actions, `upload` sends the run's `GITHUB_RUN_ID`. A review app with a bundle renderer uses it to
  tell a pull request's newer head from an older one, so an older push whose run uploads late no longer ends
  the newer head's bundle builds.

## [0.9.0] - 2026-11-26

### Added

- `pixelslash upload --bundle DIR` sends a static Storybook build instead of shots. A self-hosted review
  app with its renderer turned on shoots every story with the same viewports, themes and parameters as
  `capture`. The hosted review app does not render bundles yet (#319).
- `pixelslash builds --subproject NAME` lists a subproject's builds under the `--project` parent (#327).

### Changed

- A region whose block moved intact is now reported as a `moved` region with its offset ("moved down
  4 px, content identical") instead of red changed pixels, in `report.html` and the upload. A region's
  kind may now be `moved` (#309).
- `upload` sends each shot's capture environment with its baseline request, so a project whose
  environment changed re-baselines instead of refusing the next branch build (#321).

### Fixed

- `--help` and `-h` print the command's usage and exit 0 for every command. Before, some commands
  exited 2 with `missing value for --help` (#327).
- `compare` and `check` copy a new shot (one with no baseline) into `--out` and show it under "New on
  Branch" in `index.html` (#327).
- Capture no longer times out on pages with lazy images far below the fold. Every capture error now
  names its shot, and the retry pass reports every shot that failed again (#308).
- Upload error messages no longer print the signed query of a baseline image link (#310).

## [0.8.0] - 2026-11-21

### Changed

- Moved the npm packages from the `@hackcove` scope to `@slashsuite`: `@hackcove/pixelslash` is now
  `@slashsuite/pixelslash` (`0.8.0`), `@hackcove/pixelslash-playwright` is now
  `@slashsuite/pixelslash-playwright` (`0.1.0`), and the internal bundled engine
  `@hackcove/pixelslash-engine` is now `@slashsuite/pixelslash-engine`. Existing versions under
  `@hackcove` stay on npm.

## [0.7.0] - 2026-11-03

### Added

- The side-by-side parity view (PS-298). One review page per snapshot key (name + theme) shows the web,
  Android and iOS shots next to each other at one physical size, with a column worded `no ios twin` for a
  missing platform. Under them, the PS-296 metrics mismatches as sentences, and a similarity score per
  native column that is a hint only: it changes no status, exit code, check or count. Reached from the
  side panel's Twins row ("Compare platforms"). `pixelslash mcp` exposes it as `get_parity_view`; the read
  is `GET /api/v1/builds/:id/parity?name&theme`. See "Parity view" in `docs/cli.md`.

## [0.6.0] - 2026-11-03

### Added

- Stale twins and the release check (PS-297). Accepting a changed web shot makes each native twin of that
  name and theme stale, until a reviewer accepts a native shot of it in a native build made after that
  change; an unchanged native shot carried forward does not clear it and is held for review with the reason
  `stale`. `pixelslash parity --release <platform> --project <id>` exits **8** while any twin on that platform
  is stale or its accepted baselines drift from web (with the same `--manifest`); `--json` lists each item's
  kind, key, platform and cause or mismatches. `pixelslash status` and `pixelslash mcp` show stale twins,
  and the build read's `twins` section marks them. See "Stale twins" in `docs/cli.md`.

## [0.5.0] - 2026-11-03

### Added

- `pixelslash parity --build <id>` (PS-296) compares the layout metrics of every twin pair in a build and
  exits **8** on drift. Lengths match within one physical pixel of the coarser side
  (`max(1/scale_a, 1/scale_b)` logical px); font size and weight must be equal; colours must be equal unless
  the web → native pair is allowlisted. A repo-kept `pixelslash.parity.json` (`--manifest`) holds that
  allowlist and per-platform deliberate differences; a declaration that no longer applies is printed, not
  failed. A pair without metrics on a side is `not measured`, never drift. Each drift is one sentence
  (`Button/md-primary dark: button gap 8 web vs 6 android`); `--json` and `pixelslash mcp` carry the full
  result. See "Parity" in `docs/metrics.md` and `docs/cli.md`.

## [0.4.0] - 2026-11-03

### Added

- Twin snapshots (PS-295). A web shot and a native shot with the same name and theme are twins; viewport
  and device are not part of the key, so every match is listed. Twins come from the same build, from a
  linked twin project's newest build at the same commit, or from the current baselines, and the source is
  named. `pixelslash build <id>` prints one line per unlinked shot (`Button/loading dark has no android
  twin`) and a count of linked ones; `--json` and `pixelslash mcp` carry the full `twins` section. A
  web-only build prints nothing new. See "Twins" in `docs/cli.md`.

## [0.3.0] - 2026-11-03

### Added

- Layout metrics files (PS-294). An optional `<name>.metrics.json` beside each snapshot records the box,
  padding, gap, font and colours of each named part, in logical px from the root part's top-left.
  `docs/metrics.md` (version 1) is the schema. `import` carries the file beside its PNG, a `metrics`
  config key (default off) makes `capture`, the Storybook path and `@hackcove/pixelslash-playwright`
  write it, and `upload` sends it. The snapshot read gives a signed `metrics_url`, and `pixelslash mcp`
  exposes the parsed file. Nothing compares it yet. Without a metrics file or the key, every manifest,
  stdout line and upload is as before.

### Fixed

- `capture` now honours a per-shot a11y `scan` from config. Its watch and timing wrappers had been
  dropping the argument.

## [0.2.0] - 2026-11-03

### Added

- Native screenshots (PS-293). `pixelslash import PNG_DIR --platform android|ios --device LABEL --scale N`
  files PNGs from an Android emulator or iOS Simulator (e.g. Maestro's `takeScreenshot`) as native
  snapshots. Platform and device are part of a snapshot's identity, so native shots never diff against
  web ones or against another device's. `upload` and `compare` accept them, and the device, platform and
  scale are in the fingerprint, so a new emulator image or device is a re-baseline. A web import (no
  `--platform`, or `--platform web`) and its manifest are exactly as before. `docs/cli.md` has the flags,
  the size rule and a Maestro determinism checklist.

### Changed

- The bundled engine is named `@hackcove/pixelslash-engine` (it was `@pixelslash/engine`). It is still
  inlined in the bundle and not published on its own, so nothing a user runs changes.

## [0.1.1] - 2026-10-30

No change to the package. The first release published by `release.yml` through npm trusted
publishing, so it carries a provenance statement; 0.1.0 was published by hand without one.

## [0.1.0] - 2026-10-30

The first version of the package: a single bundle (`dist/index.js`) with
`@hackcove/pixelslash-engine` inlined, plus `diff.wasm`.

### Added

- The `pixelslash` bin: the compare run (URL pair, PNG pair, routes), `init`, `capture`, `compare`,
  `import`, `upload`, `check`, `dev`, `login`, `logout`, `whoami`, `builds`, `build`, `status`,
  `flakes`, `flake`, `project`, `mcp`, `install-browser` and `--version`. `docs/cli.md` has each
  command's flags.
- `playwright` as a peer dependency; `pixelslash install-browser` installs its
  `chromium-headless-shell` once.
- Runs on Bun (`engines.bun >= 1.4.0`).
- Firefox and WebKit capture. A variant may name `browser: "firefox"` or `"webkit"` (default `chromium`, so
  existing configs and baselines are unchanged); the browser is part of a shot's identity, so a baseline is
  matched per browser. `--browser` picks the engine for `--live` / `--local`, and `install-browser` takes
  `chromium`, `firefox`, `webkit` or `all`.

### Fixed

- The capture image could not start (`Cannot find module '@pixelslash/engine'`): the CLI lists the
  engine as a devDependency, which the image's `--production` install skips. The Dockerfile now links it.

## About this file

All notable changes to the `@slashsuite/pixelslash` npm package (`packages/cli`) are listed above, newest
first, and versions follow [Semantic Versioning](https://semver.org/). The version is
`packages/cli/package.json`'s, and a release is the tag `v<version>` (see `.github/workflows/release.yml`).

A release pull request is made with `bun run release:prepare` (`nx release --skip-publish`, set in
`nx.json`): it reads the Conventional Commits that touch `packages/cli` since the last `v*` tag, picks the
bump from them (while the major is 0, a breaking change is a minor, and `feat`, `fix` and `perf` are a
patch, unless the version is passed by hand), writes the new `packages/cli/package.json` version and
`bun.lock`, and adds the entry at the top of this file. It commits, tags and publishes nothing. Add
`--dry-run` to see the entry first. The entries up to 0.10.0 were written
by hand in the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format and stay as they are.
