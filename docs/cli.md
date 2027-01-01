# PixelSlash

PixelSlash compares two versions of a page, Main and Branch, pixel by pixel, and writes a report of what changed. It can also check a page against your design system with a vision model, which runs on your machine unless you choose a hosted one. It is a command line tool that runs on Bun.

## Install

PixelSlash is one npm package with one command, `pixelslash`. Install it, fetch a browser once, and check that it runs:

```sh
npm i -D @slashsuite/pixelslash
npx pixelslash install-browser
npx pixelslash --version
```

```sh
pixelslash install-browser [chromium|firefox|webkit|all]
```

`install-browser [chromium|firefox|webkit|all]` runs the Playwright that `capture` uses to install that browser (`chromium-headless-shell` by default; an unknown name is exit 2).

### From npm

As an npm package (`@slashsuite/pixelslash`, installed with `npm i -D @slashsuite/pixelslash`; its command is `pixelslash`, from `packages/cli`; `bun run build:cli` builds it, `npm pack` packs it), it needs Bun on `PATH` and takes `playwright` as a **peer dependency**: npm installs it beside the package, and `pixelslash install-browser` fetches Playwright's `chromium-headless-shell` once, for URL capture (`install-browser firefox`, `webkit` or `all` fetch the others, for `--browser`).

PNG mode (`--live-png` / `--local-png`) needs no browser.

### From a checkout

```bash
bun install
bun run pixelslash -- install-browser   # once, for URL capture (Playwright's chromium-headless-shell; `firefox`, `webkit` or `all` add the others)
bun run pixelslash -- <args below>
```

The `typecheck`, `lint`, `format:check` and `test` scripts that gate a change are for contributors: see [CONTRIBUTING.md](../CONTRIBUTING.md#the-gate).

## Compare two versions

Compare **Main** (the version that is live) with **Branch** (your change) and get a report of what moved. The quickest run needs no browser, only two PNGs:

```sh
pixelslash --live-png main.png --local-png branch.png --out out
```

It prints the number of changed pixels and the path of `out/report.html`; open that file in a browser. The full form, with every flag:

```bash
bun run pixelslash -- (--live URL --local URL | --live-png PATH --local-png PATH | --live-png-dir DIR --local-png-dir DIR) [--ds DIR | --file FILE_KEY] [--routes FILE] [--token-path PATH] [--out DIR] [--width PX] [--browser chromium|firefox|webkit] [--label TEXT] [--threshold 0..1] [--min-changed-pixels N] [--min-changed-ratio 0..1] [--merge-distance PX] [--min-region-area PX] [--noise-amplitude 0..1] [--max-shift 0..1] [--ignore x,y,w,h]...
```

### Main and Branch

`--live` is **Main** (prod or a main preview). `--local` is **Branch** (this worktree's preview). Both URLs must already be up: the command does not start a dev server.

### How a page is captured

Each capture waits for the page to settle before shooting: web fonts, every image loaded and then decoded (an image marked `loading="lazy"` is switched to eager first, since one far below the viewport never starts loading on its own, and the shot is of the whole page; a loaded image is not yet a decoded one, and one marked `decoding="async"` is painted as a blank box until its decode ends), the network, two animation frames, then an idle main thread, all bounded by the capture timeout, so a page that never settles fails rather than hangs. The network wait is a count of the page's requests, started before the page navigates: it waits for none to be in flight, runs the two frames, then waits for the browser's next idle callback (`requestIdleCallback`), which does not run while the page is still busy, for example hydrating. If a request started during the frames or the idle wait (even one that has already finished), it waits and runs all three again. So a page that renders "Loading..." and starts its data fetch once it has hydrated is shot with its data. It has no quiet window, so a page with nothing left to fetch or run does not wait for one. That also means a page that sits on a bare timer, doing no work, before it starts a request is not waited for: nothing short of a fixed window could see that request coming. A browser with no `requestIdleCallback` runs two more frames in its place. A websocket is not a request that finishes, so an open one never holds the count. A page that never stops requesting fails at the timeout like any other. Main and Branch are shot at once, each in its own page with its own settle.

### Choosing the browser

`--browser` (default `chromium`) picks the engine for both pages, so a pair is always shot in one browser; the report's sizes line names it (`firefox · Main 1280x720 · Branch 1280x720`). It applies to `--live` / `--local` only: with PNG inputs the pixels are already shot, and `--browser` there is exit 2. Firefox and WebKit need `pixelslash install-browser firefox` (or `webkit`, or `all`) once per machine; the capture image ships all three. Our own test runs use Chromium only, so Firefox and WebKit capture is offered but not exercised in a real browser by this repo's tests; unit tests cover the flag, the config and the shot names.

### What a run writes

A URL pair may omit `--ds` and `--file`. PixelSlash captures both pages, pixel-diffs them, stores `main.png`, `branch.png`, `diff.png`, a manifest (`changedPixels`, `createdAt`, optional `--label`, `timings`), and `report.html`, and exits 0. stdout points at `report.html`. Same store as PNG mode.

Identical shots still store a run (`changedPixels` 0). When the two PNGs are byte-equal nothing is decoded or diffed: there is no `diff.png`, the manifest carries `settledBy: "identical-bytes"`, and the report says "identical to baseline: same bytes, not diffed". Two PNGs with equal pixels but different bytes are diffed as usual.

Default `--out` is `.pixelslash`.

### Two PNGs instead of two URLs

`--live-png` / `--local-png` skip Playwright and use existing shots. `--ds` / `--file` may be omitted in this mode too: same pixel-diff store and `report.html`.

### Several pages: `--routes`

`--routes FILE` is one path per line (`/` `/pricing` …). `--live` and `--local` are origins. Without `--ds` or `--file`, each path is two captures, a pixel diff (`main.png`, `branch.png`, `diff.png`, manifest), and `report.html`. `--out/index.html` links those reports. Exit 0. With `--ds` or `--file`, each path is still two captures plus the DS judge. `--live-png-dir` / `--local-png-dir` is the GTK form (`index.png` for `/`, `pricing.png` for `/pricing`) and still needs `--ds` or `--file`.

## How the diff works

The diff counts only the changes a person would see, groups them into regions and says whether the run is `changed`. Run it on two PNGs and read the numbers it prints:

```sh
pixelslash --live-png main.png --local-png branch.png --out out
cat out/manifest.json   # changedPixels, regions, specks
```

`changedPixels` counts the pixels that differ, `regions` groups them into boxes, and a **speck** is a changed spot too small to count (more under "Regions, specks and noise" below).

### A perceptual compare

The diff is perceptual: a pixel counts toward `changedPixels` only when its colour differs by more than a small YIQ threshold (alpha blended over white) and it is not an anti-aliased edge in either shot, so `changedPixels` is smaller than a raw pixel-difference count.

### When the sizes differ

If width or height differs, only the overlapping rectangle is diffed: `changedPixels` is that overlap count, the report states both sizes, the non-overlap is not painted as changed, and the engine's verdict (`changed`) is true because the sizes differ.

### Regions, specks and noise

The changed pixels are then clustered into **regions** (`regions[]` in the manifest and the engine result): boxes with `x`, `y`, `w`, `h`, `changedPixels` and `antialiasedPixels`.

- Changed pixels with up to 48px clear between them are one region: `mergeDistance` (default 24) grows the changed area that far from each side
- a box with an area under 4px (`minRegionArea`) is a speck, dropped and counted in `specks`
- a region that is faint (90th percentile of colour distance at most 0.25, no pixel above 0.5), uneven (the spread of those distances is at least 0.3 of their mean, so a flat element that moved is never noise), and moves both lighter and darker (minority share at least 0.2), is labelled `noise`, kept in `regions`, and does not make the run `changed`.

A **`change` region** is a region that survives the speck and noise filters and is not a `shift` (below): it counts as a change, and it is what can make a run `changed`.

### Sub-pixel shifts

A region whose content moved by a fraction of a pixel, all alike (`maxShift`, 0 to 1; default 0.9), is labelled `shift`: the region's own box fits one sub-pixel shift on both axes, that fit explains at least a quarter of its colour difference, and the edge tiles in a 24px halo around the box agree with the same shift; a whole pixel moved, or a neighbour that stayed put, keeps it a `change`. `shift` regions are kept in `regions`, are drawn in their own style, and do not make the run `changed`.

### Moved blocks

A block that moved by whole pixels with its content intact (a gap grew, so everything under it moved down 4 px) is labelled `moved`, not painted as changed. The engine looks for moves inside the `change` regions, rows first and then columns, and this works when the shot's height changed too. A run of at least 12 lines whose content matches Main's at one offset is a block; the block, across the move, is at least 12 px; and the content must have left its old place on Branch, so a copy is still a `change`. The block's pixels that match Main at the offset are taken out of the run's `changedPixels` and the overlay, so red is only what really changed, such as the strip the block left behind, and the regions are found again from what is left. The `moved` region keeps them as its own `changedPixels`, so the floors weigh a move as they weighed it before it was found.

A `moved` region carries `move`: `{ dx, dy, from }`, the move in whole px (one axis is 0) and `from`, the box on Main the content came from (the region's box less the move). Its `why` reads `moved down 4 px, content identical` (or `content the same within the threshold`, when the pixels match within it rather than exactly, or `content otherwise the same`, when a few pixels of some lines do not match; those stay changed and red), and it is drawn as a calm dashed outline in the report, the review app and the PR comment. A shot whose only difference is a moved block is still `changed` (unless the floors below say it is too small, as they would have when it was red): something moved, and somebody should see it.

### When a run is `changed`

`changed` is true when the sizes differ, or a `change` or `moved` region survives and clears the floors. The numbers were chosen on `bench/corpus` (see `bench/README.md`).

## Tuning the diff

These flags tune the diff in every mode here.

Raise the threshold and set a **floor** (the least change that counts), so a run with a few stray pixels is not called changed:

```sh
pixelslash --live-png main.png --local-png branch.png --threshold 0.05 --min-changed-pixels 20 --out out
```

| Flag | Range | Default | What it does |
| --- | --- | --- | --- |
| `--threshold` | 0 to 1 | engine default | Per-pixel threshold; the default is 0.01. |
| `--min-changed-pixels` | whole number | 0 (no floor) | Floor on the run: the pixels of the surviving [`change` regions](#regions-specks-and-noise) must reach it. |
| `--min-changed-ratio` | 0 to 1 | 0 (no floor) | Floor on the run: the share of the overlap that the surviving `change` regions cover must reach it. |
| `--merge-distance` | px | 24 | Changed pixels and boxes closer than this are one region. |
| `--min-region-area` | px | 4 | A box with a smaller area is a [speck](#regions-specks-and-noise), dropped and counted. |
| `--noise-amplitude` | 0 to 1 | 0.25 | How faint a region may be and still be labelled `noise`. |
| `--max-shift` | 0 to 1 (pixels) | 0.9 | How far a sub-pixel shift may move a region and still be labelled `shift`; 0 turns the call off. |

Out-of-range or non-numeric values exit 2.

A **floor** is a minimum: a run whose surviving `change` regions add up to less than `--min-changed-pixels` or `--min-changed-ratio` is not called changed.

### How the floors combine

The floors combine with the region verdict, not beside it: they are measured on the pixels of the `change` and `moved` regions that survive (noise and shift regions and specks never count), so a run is `changed` only when the sizes differ, or those surviving pixels are at least `--min-changed-pixels` and their share of the overlap is at least `--min-changed-ratio`.

The counts are still reported when a floor says the shot is not changed.

### Options that differ from the defaults

When the options differ from the engine defaults the report states them (`Diff options: threshold 0.2`, and `Not changed: … under the floors above` when a floor decided it) and the run's `manifest.json` records them as `diff`; with none set, the report says nothing and the manifest has no `diff`.

### Skipping an area: `--ignore`

`--ignore x,y,w,h` (repeatable) is an area in image px that the diff skips: the pixels stay in both shots and the report draws a hatch over them, but nothing inside is counted, region-clustered or reported as changed. It is listed in the run's `ignored` and counted in `ignoredPixels`; the ratio floor's denominator is what was measured, so ignored pixels do not dilute it. Use it for a video, an ad, a map or live data; for secrets use a redact mask instead, which never reaches the PNG (see `masks` in the capture config). Pair mode only: it is refused with `--routes`.

## The design-system judge

The judge checks each page against the component images of your design system and reports the violations that are **new on Branch**, meaning not already on Main. It needs a local vision model; without one it says so and exits 0:

```sh
pixelslash --live-png main.png --local-png branch.png --ds ./design-system --out judged
# no judge installed: prints `skip: no judge`, exit 0
# a violation on Branch that Main did not have: exit 1
```

### Running the judge

With `--ds` or `--file`, one URL run captures both at the page width, then checks each shot against every DS component raster.

PNG mode with `--ds` copies Main's and Branch's PNGs into `--out` under the flags' names, as the raw `live.png` and `local.png` a URL run also keeps, and runs the same judge on them.

Reports violations already on Main vs NEW violations on Branch. Exit 1 if any NEW violations or if the run itself failed, else 0.

### mlx or ollama

Prefers `mlx_vlm.generate` when present (Mac). Else `ollama run qwen2.5vl` with the page shot, the DS raster, then the prompt (`ollama` on PATH; 100% local).

Install ollama and `ollama pull qwen2.5vl` (7b latest). Fallback if that does not fit: `ollama pull qwen2.5vl:3b && ollama cp qwen2.5vl:3b qwen2.5vl`. The CLI still spawns `qwen2.5vl`.

### When no judge is installed

If both `mlx_vlm.generate` and `ollama` are missing, the HTML report still writes (shots + DS, no fake violations), stdout prints `skip: no judge`, and the process exits 0. DS-match judge is optional and is not required for pixel runs on shots.

## The report

A run writes `report.html`, a page you open as a file: the changed-pixel count, both shots and the diff, cropped to what changed. For several pages it writes `index.html` that links one report each:

```sh
pixelslash --live-png main.png --local-png branch.png --out out
# then open out/report.html in a browser
```

### A pair without a design system

A one-pair run without a design system writes `--out/report.html` (open as `file://`): the changed-pixel count, the region and speck counts, both sizes, and Main, Branch and Diff. A changed shot (a `change` region survives) leads with those three **cropped to the changed region**: the union of the `change` regions plus 24px, clipped to the overlap of the two shots, scaled up with CSS so no extra file is written, and the full frame sits behind a `Full frame` click, where the Diff carries the region boxes (yellow for a change, dashed grey for noise).

A shot with no `change` region keeps the full frame as is.

### With a design system or routes

With `--ds` or `--file`, that file is header counts, side-by-side Main/Branch shots, DS rasters, and the violation list. With `--routes`, open `--out/index.html`.

## Step timings

Every run that captures, diffs, judges or uploads records how long each step took, in whole milliseconds, and keeps it on the machine. A step the run did not do is absent, never `0`: a run with no judge has no `judgeMs`.

```json
{
  "totalMs": 11934,
  "captureMs": 8412,
  "diffMs": 1203,
  "judgeMs": 905,
  "browserLaunchMs": 41,
  "captureWallMs": 2410,
  "workers": { "capture": 4, "upload": 4 },
  "host": { "cores": 16, "loadStart": 1.2, "loadEnd": 3.4 },
  "navigateMs": 180,
  "settleMs": 6120,
  "screenshotMs": 1890,
  "setupMs": 95,
  "storyMs": 0,
  "measureMs": 60,
  "settle": { "fontsMs": 70, "imagesMs": 150, "networkIdleMs": 5730, "framesMs": 170, "idleMs": 60 },
  "upload": { "totalMs": 2011, "batches": [{ "step": "open build", "count": 1, "ms": 140, "p50Ms": 140, "p90Ms": 140, "maxMs": 140, "wallMs": 140 }, { "step": "upload", "count": 12, "ms": 1790, "p50Ms": 140, "p90Ms": 210, "maxMs": 260, "wallMs": 520, "server": { "auth": 20, "build": 35, "form": 40, "digest": 18, "blob": 210, "db": 380, "flake": 95, "total": 820 } }, { "step": "finalize", "count": 1, "ms": 81, "p50Ms": 81, "p90Ms": 81, "maxMs": 81, "wallMs": 81 }] },
  "shots": [{ "name": "pricing", "captureMs": 912, "navigateMs": 17, "settleMs": 690, "screenshotMs": 205, "setupMs": 12, "measureMs": 8, "settle": { "fontsMs": 7, "imagesMs": 12, "networkIdleMs": 650, "framesMs": 21, "idleMs": 4 }, "diffMs": 130, "judgeMs": 210 }]
}
```

- `captureMs` is page load, settle and shot (absent for `--live-png`/`--local-png`, which only copy files); `diffMs` is the pixel diff and its regions; `judgeMs` the design-system judge (on `--upload`, the change-note model, counted even when its call fails). A shot taken in a browser splits `captureMs` into `navigateMs` (the page's load event), `settleMs` (the wait for fonts, images, requests in flight, two frames and an idle main thread, split into `settle.fontsMs`, `imagesMs`, `networkIdleMs` (the wait for no request in flight; the key keeps its name), `framesMs` and `idleMs` (the wait for the browser's idle callback)) and `screenshotMs` (the shot and its PNG); `browserLaunchMs` is the run's browser launch, once. Three more parts of `captureMs` say where the rest went: `setupMs` (the browser context and page the shot is taken in), `measureMs` (what is read off the page once it is shot: ignore boxes, media, composition, metrics and the accessibility scan) and, on a Storybook route only, `storyMs` (the wait for the story's own render signal, which sits inside `settleMs`, so it is not added to the other parts). Pages are shot at once (a pair's two, and several in `capture` and `check`), so a pair's parts add both pages and can exceed its `captureMs`, and a run's summed `captureMs` can exceed its `totalMs`: `captureWallMs` is the capture's wall clock, to read against that summed worker time, and `workers.capture` is how many shots ran at once (the concurrency, or fewer when there were fewer shots). `workers.upload` is the same for the upload's requests. The shot count in the stderr line is the shots that were timed: `compare` leaves out shots only one side has. Each top-level step is the sum over the shots that did it, `shots` lists them slowest first, and `totalMs` is the command's wall clock (app start and browser launch included for `capture` and `check`). Each upload batch carries the spread of one request's latency (`p50Ms`, `p90Ms`, `maxMs`, nearest rank, so `p50Ms` is no more than `p90Ms`, which is no more than `maxMs`) and its own `wallMs`, from the kind's first request starting to its last ending, which is less than `ms` when requests overlap. `server` is the server's own split of the kind's requests, read from the `Server-Timing` header of the attempt that answered each one ([API](#api)) and summed over the kind in whole milliseconds, like `ms`: a shot upload names `auth`, `build`, `form`, `digest`, `blob` (only when it sent bytes: the check for the image and, when the org lacks it, the write), `db`, `flake` and `total`, a finalize `auth`, `build`, `finalise`, `sync`, `baselines`, `measure`, `removed` and `total`, and any other request `total`, plus `auth` once it gets that far. The finalize is the last request, so its `server` split reaches the command's own output but not the build's stored profile. `total` is the server's time from receiving the request to answering it, so `total` against the client's `ms` is the wait before the handler, the network and any retries; the other parts are inside `total` (except that concurrent writes can make `blob` add up to more than the wall time), and what they leave out is the work between them. A part's name is up to 32 characters and a batch keeps at most 16 parts. `server` is absent when the server sent no `Server-Timing` (an older or other server), and a build from an older CLI has none. `host` is the machine the run was on: `cores` (the parallelism the OS reports) and the one-minute load average at the start (`loadStart`) and end (`loadEnd`) of the run, so a number can be read against how busy the machine was. All of these are optional: a run that did not do a step leaves it out.
- It is in the pair run's `manifest.json` as `timings` (a reader that does not know the field ignores it, and a manifest from before it reads as having none) and in its `report.html` as a **Timings** table, slowest shot first. `compare`'s `index.html` and `check`'s report index have the same table, and `capture --json` and `check --json` carry `timings`.
- Every one of these commands ends with one line on stderr, with the steps it did: `timing: 12 shots, capture 8.4s, diff 1.2s, total 9.9s`. An upload's line also says where its time went and how many workers each phase had: `timing: 756 shots, capture 8.4s (4 workers), diff 1.2s, re-capture 3.0s (2 workers), upload 16.5s (requests 2.0s, finalize 1.1s, 4 workers), total 24.9s`. `re-capture` is the time during which at least one re-capture was running, `requests` the wall clock of the shot uploads and `finalize` that of the finalize; the phases overlap, so they do not add up to the total. stdout, including its first line, and the exit code are as they were.
- The shot dir's `manifest.json` (see [Snapshot capture](#snapshot-capture-the-pinned-image)) carries no timings: it has no timestamps, so two captures of the same build still write the same bytes.
- Timings leave the machine only with `--upload`, in the finalize body, to the server you named (`timings` there, [API](#api)). The server stores all of it with the build (the steps, the capture parts and settle split per shot and in total, `browserLaunchMs`, `captureWallMs`, `workers`, `host` and each batch's spread) and shows the run's profile on the build page's "This run" card: capture wall time against worker time with the worker count, each capture part's share of worker time, the p50 and p90 of each request kind, and the host's cores and load. The one machine fact that goes with it is `host`, the core count and load average: it is not a shot, and it goes only to the server you named, with `--upload`. A body without timings is ignored, and a body of an older shape (none of the later fields) is stored as it was sent; a malformed `timings` is dropped, not a 400, and a malformed later field is dropped alone, the rest of the timings kept. The finalize cannot include its own duration, so the server's copy is the figures up to the finalize; the stderr line and `upload.batches` on the machine count it. A batch's `ms` is the summed time of its requests, which run up to four at a time, so it can exceed the upload's `totalMs`.

### Server timings

The hosted app times its own steps on every build, in whole milliseconds, in the same D1 as the build and nowhere else (no outside telemetry). They are columns on the build, so the diff run and the explain queue each write theirs without reading the other's:

- `queueMs` (shown as "before diff"): the build's creation to the diff run's claim, so the CLI's uploads and any wait; the diff runs inside the finalize request, so there is no queue in it. Absent on a re-run (a resume after a stop, or a reviewer re-diffing a shot), whose build was created long before; the build is then marked `rerun`.
- `diffMs`: the diff, also when it ended in an error. `explainMs`: the queue's explanations, from the diff's end to the last shot settling. `summaryMs`: the build summary. A step the build did not run (no model, nothing to explain) is absent, never `0`.
- The end is `finishedAt`, moved by each AI step that finishes after the diff; the total is `finishedAt` minus the claim, so it is the build's whole server run. A new run clears the previous run's `explainMs` and `summaryMs`.

- Per shot, `snapshots.diff_ms`: how long the server took to compare that shot (both images read and diffed, the carried shot's compare included), written by the run that measured it. A resumed or re-run build rewrites only the shots it measured; a CI result, a new shot, a failed diff or a shot older than the column has none. On Workers the clock moves only at I/O, so the time runs to the compare's last read or write: an unchanged shot's diff after its last read is not in it.

The build page shows them under its header in a **This run** card, with the CLI's step timings when the upload carried them. The card adds the wall time (creation to `finishedAt`), the build's counts (shots, compares on the server or by CI, shots not measured, shots skipped as flaky, flake re-captures the CLI's evidence names, and on the default branch the shots auto-accepted), the per-compare time (median, 95th percentile or slowest, `n`, and the three slowest shots by name), and the model's tokens: in, out and total, from the endpoint's `usage` on each stored explanation and on the summary, with the calls they cover. A reply without `usage` counts as a call that did not report, never as an estimate, and a failed call stores nothing. Each figure says whether the server stored it, the CLI sent it, or it was derived; a build with none of them says so instead. The shot page shows the shot's compare time when it has one. The branch page states, over the branch's last 20 builds, the build count, the median and 95th percentile wall time, the total compares and the median compare time, each with its `n`, and a sparkline of wall time from three finished builds up. The org's **Timings** tab shows, per project, the median and 95th percentile of each step (nearest rank) over builds that finished in the last 30 days, newest 5000 at most; a smoke org has none, and a build that took a second run (`rerun`) is left out, since it holds the numbers of its last run only. Neither changes a verdict, a budget or the 25 s limit.
## Start a repo: `pixelslash init`

`pixelslash init` writes `pixelslash.config.ts` for you from a few questions, so a first `capture` needs no hand-written config. Answer the questions with flags and it asks nothing:

```sh
pixelslash init --url http://localhost:3000 --routes /,/pricing --yes
```

The full form, with every flag:

```bash
pixelslash init [--url URL | --storybook URL] [--routes PATH,...] [--viewports WxH,...] [--themes THEME,...] [--server URL] [--project NAME] [--yes] [--force]
```

- It writes `pixelslash.config.ts` from a few questions on stdin (a terminal or a pipe, one answer per line; an empty answer takes the default in brackets). Each flag answers its question instead; `--yes` takes the default for every question no flag answered and asks nothing.
- The app URL is probed for `<url>/index.json`: when it answers as a Storybook index, the config gets `storybook: { url }` and no routes are asked. `--storybook URL` says so without the probe. A URL that does not answer is just an app; nothing has to be running.
- The variants are every viewport × every theme. The project-wide `flaky: "review"` is written commented out, as the default it already is.
- The server is `--server`, else `PIXELSLASH_SERVER`, else asked (blank for none). When this machine holds a token for it (`pixelslash login`, or `PIXELSLASH_TOKEN`) the project is read from the server: the only one the token sees, or the one you name when it sees several. Not logged in, `upload.project` is left commented. **No token is ever written into the config.**
- It appends `pixelslash-snapshots/` and `.pixelslash/` to `.gitignore` when they are missing (a line with or without its slashes counts), so a second run changes nothing.
- It prints the next commands: `pixelslash check`, `pixelslash capture --upload`, and the CI steps from [Block CI on review](#block-ci-on-review).
- An existing `pixelslash.config.*` is kept and the run exits 2, unless `--force`. A bad answer (a URL that is not http(s), a route without a leading `/`, a viewport that is not `WxH`, a theme other than `light` or `dark`) exits 2 and writes nothing.

## Snapshot capture (the pinned image)

`pixelslash capture` shoots every route × variant in a config into a shot dir plus `manifest.json`, for upload to a PixelSlash server, which compares each shot with its **baseline**, the earlier accepted shot of the same page ([Baselines and branches](concepts/baselines-and-branches.md)). Run it inside the pinned capture image: it fixes Bun, Playwright, Chromium, Firefox, WebKit and the font set, and each shot records what rendered it, so a shot from a different setup is named as one.

```bash
docker build -f docker/capture/Dockerfile -t pixelslash-capture:dev .
docker run --rm --network host -v "$PWD:/work" pixelslash-capture:dev capture
```

The same run with every flag it takes:

```bash
docker run --rm --network host -v "$PWD:/work" pixelslash-capture:dev capture [--config FILE] [--out DIR] [--only NAME]... [--concurrency N] [--json]
```

A release also publishes the image: pushing a `v*` tag builds it and pushes `ghcr.io/slashsuite/pixelslash-capture:<version>` (`v0.1.0` becomes `0.1.0`; `linux/amd64`). Pull it in place of the local build, and pin by digest in CI. The licences of the bundled fonts (Liberation, DejaVu, Noto Color Emoji) are in the image under `/usr/share/doc/pixelslash-fonts/`.

`--config` defaults to the first `pixelslash.config.{ts,js,mjs,json}` in the working dir (JS/TS: the default export). `--out` defaults to `pixelslash-snapshots`. `--only NAME` (repeatable) captures just those routes or stories, every variant; an unknown name is exit 2. `--concurrency N` takes N shots at once instead of the config's [`concurrency`](#the-config-file) (a whole number from 1 to 32, else exit 2), and with `--upload` it also bounds the flake re-captures. `--json` prints `{ measured: "local", uploaded: false, manifest, shots, timings }` instead of the summary, each shot with its `name`, `variant`, `browser`, `viewport`, `theme`, absolute `file` and `media` (see the media note under `ignore`); it is what the `capture_local` MCP tool returns. Exit 0 on success, 1 when a page cannot be captured or the start command fails, 2 on a bad flag or config.

A shot whose page crashes (Chromium lost it, usually under load) is captured once more in a fresh browser context, after a `warning: <route> (<variant>): the page crashed during goto|settle|screenshot; captured again in a fresh context` line on stderr. A second crash fails the shot as any other capture error does, naming the shot, the step and that the one retry was spent; the run does not continue past it. A crash is retried at once. A timeout (a story that did not render, a navigation that did not answer, a page that did not settle) is not fatal yet, because on a busy machine it says the machine was slow, not that the page is broken: that shot is set aside, the run carries on, and once every other shot has finished the set-aside shots are shot again one at a time, each with its full `stabilise.timeoutMs`. `retry: N shots timed out under load; retried alone after the run: <shot>, <shot>` goes to stderr when any were set aside, naming each shot as `<route> (<variant>: <theme>, <width>x<height>)`. Every set-aside shot is retried. One that times out again fails the run, with its usual message plus `; retried alone after the run and timed out again`; one that fails some other way on its retry fails it with that error. When several fail again, the error is `N shots failed again when retried alone after the run:` with one line per shot under it. So a page that really never renders still fails, and at most one attempt later than before. In a `capture` run every capture error names its shot the same way, in front of the message, a re-capture under `--upload` included. An HTTP error, a story that errors and any other failure stops the run at once, with no retry, and shots set aside by then are not retried. Exit codes and stdout are unchanged. This is separate from `--flake-retries`, which re-shoots pages that render unstably.

`capture --upload` reuses preview pages for Storybook routes: each worker keeps one preview page open and tells it to render the next story in place, which skips most of the load and boot of a fresh page. A worker's first story on a page, and a story with an accessibility scan under a paused clock (the scan resumes the clock, so that page is not kept), load the page as a fresh page does and count as fresh shots. A page a story fails, throws or times out on is closed, and that story is shot again on a fresh page before it counts as a failure. A shot switched to in place is not always byte for byte what a fresh page shows, so before it is uploaded each one is compared with its baseline: a shot that is byte for byte its baseline is kept, and any other (one that differs, or one with no baseline) is shot again on a fresh page, whose PNG replaces it on disk and in the upload. When that fresh shot equals the baseline the shot is unchanged; otherwise the flake retries run against it as usual, and this check runs even with `--flake-retries 0`. How many were shot again goes to stderr as `reuse: N re-shot on a fresh page`. These fresh shots run as many at once as the capture did, so a change that touches every story shoots them all fresh together; a fresh shot that times out there is shot once more on its own, with nothing else shooting, after a `retry: <shot> timed out under load on a fresh page; shot again alone` line on stderr, and only a second timeout fails the upload, with its usual message plus `; shot again alone on a fresh page and timed out again`. Every other command shoots each story on a fresh page: `capture` without `--upload`, `check`, `dev`, the pair modes, and the re-captures of `upload` and of the flake pass.

### The manifest and the fingerprint

Each capture writes `manifest.json` beside the PNGs. It lists every shot and what rendered it, and it is the file `pixelslash upload` reads:

```sh
cat pixelslash-snapshots/manifest.json
```

`manifest.json` (version 1) lists one entry per PNG; it has no timestamps, so two captures of the same build write the same bytes:

```json
{
  "version": 1,
  "snapshots": [
    {
      "name": "pricing",
      "path": "/pricing",
      "variant": { "name": "desktop", "browser": "chromium", "viewport": { "width": 1280, "height": 720 }, "theme": "light" },
      "tags": ["web", "billing"],
      "diff": { "threshold": 0.05 },
      "ignore": [{ "x": 40, "y": 40, "width": 400, "height": 200 }],
      "flaky": "review",
      "file": "pricing/desktop.png",
      "fingerprint": { "image": "version:0.1.0-dev", "browser": "chromium 148.0.7778.96", "fonts": "sha256:…" }
    }
  ]
}
```

The **fingerprint** says what rendered the shot, and the environment it was shot in ([Fingerprints](concepts/fingerprints.md)). A server compares a shot only with a baseline of the same fingerprint; `compare` and `check` warn and diff anyway. `image` is `PIXELSLASH_IMAGE_DIGEST` when the run is given it (`-e PIXELSLASH_IMAGE_DIGEST=$(docker inspect --format '{{index .RepoDigests 0}}' …)`), else `version:<image version>`. `fonts` hashes every font file fontconfig can see.

`diff` is the resolved diff options (`{}` when none are set; a manifest written before the field existed reads as `{}`), and `ignore` the resolved ignore boxes in image px (`[]` when none; a manifest written before the field existed reads as `[]`). Nothing in `ignore` is painted: the PNG holds the real pixels. `file` is relative to the manifest's directory and must stay inside it. See [Uploading to a server](#uploading-to-a-server) for `--upload`.

Outside the image, `capture` still works but warns on stderr and records `image: "bare"`. Do not baseline from a bare machine: its own fonts and installs shift text and SVG rendering, and every shot will differ from the image's.

### The config file

`pixelslash.config.ts` (or `.js`, `.mjs`, `.json`) says what to shoot. This is the smallest one that works, and `pixelslash init` writes it for you:

```json
{
  "baseUrl": "http://127.0.0.1:4173",
  "routes": ["/", "/pricing"]
}
```

The same file with every key set, the other keys are described on the sections that follow:

```json
{
  "baseUrl": "http://127.0.0.1:4173",
  "start": { "command": "bun run preview", "readyUrl": "http://127.0.0.1:4173", "timeoutMs": 60000 },
  "setup": "./e2e/sign-in.ts",
  "routes": ["/", { "path": "/pricing", "name": "pricing", "masks": [".clock", { "x": 0, "y": 0, "width": 200, "height": 40 }], "ignore": [".live-chart"], "tags": ["billing"], "diff": { "threshold": 0.05 } }, { "path": "/dashboard", "variants": { "mobile-dark": { "diff": { "minChangedPixels": 50 } } } }],
  "variants": [
    { "name": "desktop", "viewport": { "width": 1280, "height": 720 } },
    { "name": "mobile-dark", "viewport": { "width": 390, "height": 844 }, "theme": "dark", "browser": "chromium" }
  ],
  "masks": ["[data-pixelslash-mask]"],
  "tags": ["web"],
  "diff": { "threshold": 0.02 },
  "stabilise": { "animations": true, "caret": true, "clock": "2026-01-01T00:00:00.000Z", "timers": true, "deviceScaleFactor": 1, "timeoutMs": 8000 }
}
```

- `baseUrl` must already be up, unless `start` is given: then the command runs first (in the container, from the working dir), its `readyUrl` (default `baseUrl`) must answer below 400 within `timeoutMs`, and the command's whole process group is stopped after the run. Its output goes to stderr. If `readyUrl` already answers before the command runs (another run on the same port), or the command has exited by the time it answers, the capture fails with exit 1 and writes nothing: the answer would be someone else's server.

- `routes` are paths or objects. `name` defaults to the path's slug (`/` is `index`; a query string is slugged too, so `/search?q=a&page=2` is `search-q-a-page-2`). Top-level `masks` and `tags` apply to every route. A route `path` may carry a query string; it is sent as written and recorded as-is in the manifest's `path`.
- `a11y: true` scans every settled page for accessibility violations (PS-238; default `false`, and then nothing is scanned and nothing is claimed; any other value is a config error). See [Accessibility checks](#accessibility-checks-violations-that-are-new-on-branch).
- `concurrency` is how many shots `capture` and `check` take at once: a whole number from 1 to 32 (anything else is a config error naming the key). Unset, it is the CPUs available to the process that the machine is not already using (CPUs minus the 1-minute load average, rounded down), at most 10 and at least 1, so a 2-CPU CI runner at rest takes 2, an idle desktop with 12 takes 10, and the same desktop at a load of 6.5 takes 5 and at a load of 30 takes 1. When the load lowers the count, stderr says so once: `concurrency: 5 (12 CPUs, load 6.5); the machine is busy, so fewer shots at once`. A `concurrency` you set is obeyed as given and prints nothing. `--concurrency N` on `capture`, `check`, `capture --upload` and `upload` sets it for one run and beats the config (flag, then config, then the default); it takes the same whole numbers from 1 to 32 and anything else is exit 2 naming `--concurrency`. It also bounds the re-captures of changed shots that `upload` and `capture --upload` make for flake detection (a shot's retries run together, up to this many at once). Ten is the highest count measured and the fastest on five cores (ten logical CPUs); `bench/PERF.md` has the run, and its pixel check, which found two shots with small unstable regions that came out different from a 4-worker run. Every worker is a renderer with its own page, so memory grows with the count (about 1 GB for ten), and the workers share the CPU: if a page runs out of its `stabilise.timeoutMs` only at a high count, lower this rather than raising the timeout. `pixelslash dev` takes one shot at a time whatever this says. In the docker image a count above 4 is untested with Docker's default 64 MB of `/dev/shm`, where Chromium keeps `--disable-dev-shm-usage` and a crowded renderer can lose its page (a crashed page is captured once more, see below); `docker run --shm-size=1g` avoids that.
- `concurrency` is not how many comparisons run at once: that is the environment variable [`PIXELSLASH_DIFF_CORES`](#environment-variables), which is not a config key. `concurrency` bounds the browser pages shooting; `PIXELSLASH_DIFF_CORES` bounds the local pixel diffs, each on its own core (a whole number from 1 to 32; unset or empty, the same default as `concurrency`: the free cores, at most 10, at least 1; anything else is exit 2 naming the variable, before any work starts). `1` diffs in the CLI's own thread, one shot at a time; more runs that many diffs at once, each in a worker thread, and the workers end with the run. It covers every comparison the CLI makes on your machine: `compare`, `check`, `dev`, a PNG pair or `--routes` run, the measure `upload` makes before it sends shots, and the flake re-checks (`flake`, and the re-captures of `upload`). The rows, files and report are the same whatever the count. An upload measures up to four shots at once, so with fewer cores than that a shot's `diffMs` includes its wait for a free core. It does not cover the review server's own diff, which runs on Cloudflare Workers with no threads, nor the benchmark's.
- `metrics: true` writes each shot's layout metrics file (PS-294; default `false`, and then nothing is read and the output is as before; any other value is a config error). See [Layout metrics per shot](#layout-metrics-per-shot) and [docs/metrics.md](metrics.md).

### Tolerance, flaky policy and retries

[Flaky shots](concepts/flaky-shots.md) explains flaky shots end to end; this section is the config keys.

Three keys decide how a shot is compared and what happens when it differs from itself. Set them at the top level for every route, or on one route:

```json
{
  "diff": { "threshold": 0.02 },
  "flaky": "review",
  "flake": { "retries": 2 }
}
```

- `diff` sets the diff tolerance a shot is compared with, as `{ threshold?, minChangedPixels?, minChangedRatio?, mergeDistance?, minRegionArea?, noiseAmplitude?, maxShift? }` (the same keys as the pair-mode flags; unknown keys, a threshold, ratio or amplitude outside 0 to 1, or a non-integer pixel count is a config error naming the key). It is allowed at three levels: top level (the project default), on a route, and per variant on a route as `variants: { "<variant name>": { "diff": {…} } }` (the name must be one of the config's `variants`). The most specific wins, key by key: variant > route > project > engine default. So the `/dashboard` route above compares `mobile-dark` with `minChangedPixels: 50` and `threshold: 0.02`, and every other variant of it with `threshold: 0.02` only. The resolved options are written to each manifest entry as `diff` and uploaded; a key nobody set is left out so the engine default still applies to it. The config lives in your repo, so a tolerance is reviewed and versioned with the code.
- `flaky` is the flaky policy, `"review"` (the default) or `"skip"`. It is set at the top level (the project default) or on a route; a route's own wins. Any other value is a config error naming its path (`routes[2].flaky must be "review" or "skip"`). The resolved policy is written to each manifest entry as `flaky` and sent with a shot found flaky on upload; what it does to the build is the server's call. See [Flaky shots](#flaky-shots).
- `flake: { "retries": N }` is how many more times `--upload` captures a shot that differs from its baseline (default 2; 0 turns it off). It must be a non-negative integer; `--flake-retries` overrides it.

### Variants: browsers, viewports and themes

A variant is one way to shoot every route: a browser, a viewport and a theme. Two variants double the shots:

```json
{
  "variants": [
    { "name": "desktop", "viewport": { "width": 1280, "height": 720 } },
    { "name": "mobile-dark", "viewport": { "width": 390, "height": 844 }, "theme": "dark", "browser": "chromium" }
  ]
}
```

- `variants` default to one: Chromium, 1280×720, light. `theme` sets `prefers-color-scheme`. `browser` is `chromium` (the default, so a config that names none shoots as it always did), `firefox` or `webkit`; anything else is a config error. The browser is part of a shot's identity: a variant's default name carries it (`firefox-1280x720-light`), one page × three browsers is three shots, and each is diffed only against the baseline taken in its own browser, never across browsers (a shot whose browser has no baseline is new). Each browser is launched once per run, and each manifest entry's fingerprint names the browser that took it. The same settle applies in all three: a page that never settles fails in each, bounded by `timeoutMs`. Playwright's `launchOptions` (and the Chromium flags the image pins) apply to Chromium only.

### Pages behind a sign-in: setup

`setup` runs once before the first shot and signs your capture in, so pages behind a login can be shot. Point it at a module:

```json
{ "setup": "./e2e/sign-in.ts" }
```

- `setup` is the way in to pages behind sign-in: the path to a JS/TS module (relative to the config file) whose default export is an async function. It runs once, after `start` is ready and before the first shot, with `{ page, context, baseUrl }` (Playwright, in a fresh context whose `baseURL` is `baseUrl`, at the first variant's viewport and on the real clock). It runs in the first variant's browser; whatever it leaves in that context, cookies and local storage, is given to every shot, in whichever browser. The session is held in memory only: it is never written to the shot dir, the manifest or an upload. A setup that throws fails the capture with exit 1 and names the file; one that cannot be loaded or does not export a function is exit 2. Type it with `CaptureSetup` from `@slashsuite/pixelslash-engine`.

  ```ts
  // Sign in through the form. The password comes from env, never the config.
  export default async ({ page }) => {
    await page.goto("/login");
    await page.fill("#email", "visual@example.com");
    await page.fill("#password", process.env.APP_PASSWORD);
    await page.click("button[type=submit]");
    await page.waitForURL("**/dashboard");
  };
  ```

  ```ts
  // Reuse a saved session: a Playwright storageState file kept outside git, named in env.
  export default async ({ context }) => {
    const { cookies } = JSON.parse(await Bun.file(process.env.APP_SESSION_FILE).text());
    await context.addCookies(cookies);
  };
  ```

  A setup can also seed data (it runs in the CLI's process, so it may spawn a seed script). `apps/web/e2e/dogfood-orgs.config.ts` is a worked example: it starts a local build of the review app, signs in through a GitHub stand-in and seeds fixed rows. There is no separate `storageState` option, because the second example above covers it in three lines.

### Storybook stories

Storybook needs no route list: give `storybook` its URL and every story is shot.

```json
{ "storybook": { "url": "http://127.0.0.1:6007" } }
```

- `storybook` shoots the stories of a running Storybook without a hand-written route list. Once the app is up (after `start`), capture reads `<url>/index.json` (Storybook 7+; `docs` entries are skipped, only `type: "story"`) and adds one route per story × each combination of the listed `globals` (no globals: one per story), each then × the config's `variants`. `url` is required; `baseUrl` defaults to it, so a Storybook-only config needs no `routes`. Example:

  ```json
  { "start": { "command": "bun e2e/serve.ts", "readyUrl": "http://127.0.0.1:6007" },
    "storybook": { "url": "http://127.0.0.1:6007", "globals": { "theme": ["default", "catppuccin-mocha", "thrifty-paper"] }, "include": ["**"] } }
  ```

  - Each story is shot at `/iframe.html?id=<id>&viewMode=story&globals=<k>:<v>;…`. Its shot `name` is `<title>-<story name>` lower-cased and slugged, plus `@<k>=<v>` per global in the order the config lists them (`ui-primitives-card-story@theme=thrifty-paper`). The name is built from the index entry alone, so it does not change between runs; the server keys a shot on it. A global's name or value may not contain `:` or `;`, and a value may not repeat.
  - A story that renders every global value itself (an all-themes overview) opts out of the product with the Storybook tag `pixelslash-once`: it is shot once, at the globals' defaults, as `<title>-<story name>` with no `@<k>=<v>`, and every other story is still shot per combination. The tag is read from `index.json` (a story's parameters are not in it), so it is explicit and nothing is de-duplicated by comparing pixels. Set it on the story (`tags: ["pixelslash-once"]`) or on a file's `meta`. Note that the story's shot name changes once, so its old per-theme baselines drop out.
  - A story sets its flaky policy (below) with the tag `pixelslash-flaky-skip` or `pixelslash-flaky-review`. Any other `pixelslash-flaky-…` tag, or both on one story, is a config error naming the story.
  - `include` (default `["**"]`) and `exclude` (default `[]`) are globs matched against the story id or its title; a story is shot when it matches `include` and not `exclude`. Nothing left after the filter is a config error, so a run that shoots nothing cannot pass.
  - Top-level `masks`, `tags` and `diff` apply to every story. `start.url` is not read; use `readyUrl` (it defaults to `baseUrl`, so to the Storybook's `url`).
  - Besides the usual settle, a story waits for Storybook's own signal (the preview shows `#storybook-root` with content), inside the same `timeoutMs`. A story that throws (Storybook's error display) or names no story fails the capture by name, and so does one that never renders.
  - A story shot is cropped to the story, not the variant's viewport (PS-286). After the settle, capture takes the union of the boxes of everything visible under `#storybook-root` and of every visible element portalled into `<body>` beside it (popovers, menus, dialogs, toasts), grows it by 8 CSS px, rounds it out to whole CSS px, clips it to the page and cuts the PNG to that, so a 50 px button is about 66 px square. A story with `parameters.layout: "fullscreen"` (Storybook marks `<body>` `sb-main-fullscreen`) keeps the full page, as does one whose content box fills it. Ignore and mask rectangles and selectors, media warnings and composition boxes are measured on the same page and shifted by the crop origin, so they sit on the same pixels in the cropped image. Routes (every URL that is not a story) and `@slashsuite/pixelslash-playwright` shots are never cropped. A crop is part of the PNG, so a baseline taken before it is a different size: the server diffs the overlap and states both sizes.
  - Storybook routes and hand-written `routes` can be mixed; two that land on the same name are a config error naming both. It reads `index.json` over HTTP and never imports Storybook, so the project needs no Storybook dependency from us.

### Masks and ignore areas

A **mask** hides content that must never leave the machine (a secret, a person's data). An **ignore** area keeps the pixels but tells the diff to skip them (a video, an ad, live data). Both are CSS selectors or rectangles:

```json
{
  "masks": [".account-email"],
  "ignore": [".live-chart"]
}
```

- `masks` are **redact**: CSS selectors (every match) or rectangles in full-page CSS px (scaled by the device scale factor); both are painted `#FF00FF` before the PNG is written, so the content never leaves the machine. A selector that matches nothing prints a warning. Use it for secrets and personal data.
- `ignore` is the opposite: areas the diff skips while the real pixels stay in the PNG, so the report can hatch them over the shots. Same shapes as `masks`: CSS selectors (every match) or rectangles in full-page CSS px, and every element carrying `data-pixelslash-ignore` is one without a config entry. Selectors are resolved to boxes in the live page at shot time, in full-page coordinates, scaled by the device scale factor and clipped to the image; nothing is painted. A selector that matches nothing prints a warning. It is allowed at the same three levels as `diff` (top level, on a route, per variant on a route), but the layers **add up** rather than override: project + route + variant. Use it for videos, ads, maps and live data. Capture only records the boxes: the diff that skips them is the pair-mode CLI's, or the server's once uploaded.
- **Media is warned about, never fixed** (PS-230). Media renders unreliably: a spinner arc, a poster that arrives late. After the settle, capture measures every `<video>` and `<audio>` on the page (`getBoundingClientRect`, whole CSS px from the top of the document, grown outward so the box pastes into an `ignore` rect as it is) and warns once per shot and rect: `warning: <video> at 580,36 112x118 on overview (desktop): media renders unreliably; add an exclusion zone (route.ignore) for this shot`. A story's route is not in the config, so its warning says to put `data-pixelslash-ignore` on the element in the story. A medium wholly inside an `ignore` area (a rect, a selector, a `data-pixelslash-ignore` element) is already excluded and does not warn; one only partly inside still does, with its whole box. The same boxes are each shot's `media` in `capture --json` and `check --json` (`[]` for none, otherwise `{ tag, x, y, width, height }`) so CI can act on them, and `pixelslash flake` offers the ignore rect for each as its first suggestion. Nothing is paused, seeked, frozen, masked or ignored for you; the PNG and every diff are as they were, and the manifest does not carry it, so it stays byte-reproducible.

### Stabilise: what is frozen before a shot

`stabilise` freezes what moves on its own (animations, the caret, the clock, timers), so the same page gives the same pixels twice. The defaults suit most pages; change one when a page needs it:

```json
{ "stabilise": { "animations": true, "clock": "2026-01-01T00:00:00.000Z", "timers": true } }
```

- `stabilise` defaults: animations and transitions off (finite ones jump to their end, infinite ones reset), caret hidden, `Date.now()` / `new Date()` frozen at `clock` (`false` for the real clock), page timers (`setInterval` / `setTimeout`) paused so carousels and tickers capture the same every time (`timers: false` lets them run; with `clock: false` they run too, and `timers: true` there is an error), device scale factor 1. Every capture also waits for the page to settle (fonts, images, no request in flight, two frames), bounded by `timeoutMs`; the settle cannot be turned off. Several shots are taken at once (the top-level [`concurrency`](#the-config-file), by default the machine's core count up to ten), each in its own browser context with its own settle, so the waits overlap and none is shortened; the manifest's order is the same as one at a time, and so are the PNGs apart from the odd shot with an unstable region. Each shot keeps its own `timeoutMs`, and the workers share the CPU: a page that only just settles in time when shot alone can run out of time here, so lower `concurrency` on a busy or small machine. With timers paused the settle never advances the page clock, so no timer fires during it either (a page that needs a delayed timer to render takes an [`advance` action](#actions-act-on-the-page-before-a-shot), or `timers: false`; Playwright's paused clock still runs zero-delay timers at load).

### Actions: act on the page before a shot

A route can act on its settled page before it is shot: open a menu, type into a field, hover, and let the page's timers run for a set time. This route opens a menu and shoots it once the panel the menu shows after 150 ms is up:

```json
{ "routes": [{ "path": "/inbox", "name": "inbox-menu", "actions": [{ "click": "#menu-button" }, { "advance": 150 }] }] }
```

- `actions` is a list run in order, after the page has settled: `{ "click": "<selector>" }`, `{ "hover": "<selector>" }`, `{ "type": "<selector>", "text": "<text>" }` (key by key, so the page's key handlers run) and `{ "advance": <ms> }`. A selector must match one element, which Playwright waits for (visible and still, for a click or hover); the actions and the settle around them share the shot's `stabilise.timeoutMs`. An action that fails (no match, two matches, out of time) fails the shot with exit 1 and names the action. After the last action the page settles again (fonts, images, the network, two frames), so what an action started is waited for too. Any other shape is a config error naming its path.
- `advance` moves the paused page clock forward by that many ms, which fires every timer due in that time and no other. Nothing waits on the wall clock, so a shot after an advance is as byte-stable as one without: the same actions give the same PNG twice. It needs the paused clock, so with `stabilise.timers: false` (or `clock: false`) an `advance` is a config error. One advance is at most 60000 ms, and so are the advances of one action list added together (a route's `actions`, or one story's): more is a config error, because the clock runs every timer callback due in that time and a longer advance could hang the shot. A click needs no advance to show what it opens at once; a UI that appears after a delay needs one at least as long as the delay.
- A route without `actions` is captured exactly as before. Each shot of a route runs its actions in a fresh page, once per variant.
- A Storybook story takes its actions from `storybook.actions`, keyed by story id: `"storybook": { "url": "…", "actions": { "ui-menu--default": [{ "click": "button" }, { "advance": 150 }] } }`. An id that names no story being shot is a config error. A story with actions is always shot on a fresh page, never on a reused preview page.

### Composition-only projects: what is styled outside the library

A project that builds its pages only from one design-system library's components can say so, and each capture then lists every element styled outside that library (ob 1850). It is a DOM measurement: no model is asked, nothing is judged, and exit codes do not change. A project without the key captures exactly as before.

```json
{
  "composition": {
    "library": "@hackcove/ui-react",
    "name": "UISlash UI",
    "custom": [{ "selector": ".hero-art", "reason": "the landing art is drawn by hand" }]
  }
}
```

- `library` is the npm package name; it must be installed in `node_modules` at or above the config's directory, or the capture stops before any shot (exit 2). `name` is what the lists call it (default: the package name). `custom` declares special cases by CSS selector, each with a reason; an unknown key, or an entry without both, is a config error naming it.
- The marker `data-pixelslash-custom="<reason>"` on an element does the same as a `custom` entry, from the page itself. A special case is listed with its reason and is never a gap; nothing inside it is walked.
- **What counts as the library's:** the class strings in the installed package's own JS (its string literals made only of class-like tokens; its dependencies' JS is not read). A class on an element is the library's when some whole library string is on that element. An element is a library element only when a whole string of two or more classes is on it: a one-class string (`"relative"`) covers that class but does not make an element the library's, since an app writes such classes by hand too. The inline style properties the library's JS sets itself (`style: { backgroundColor }`, `.style.x =`, `setProperty("x")`) are the library's on a library element.
- **What counts as custom**, per route and variant, walking the live page after it settles: an element with classes but none of the library's (`element`: a hand-rolled styled element), a library element with classes the library does not give added to it (`class`), and an inline style the library does not set (`style`). Hidden and zero-size elements are skipped, and so are `<html>` and `<body>` themselves (a style on them tints the whole shot); their children are walked.
- Each finding has the shot, a selector (a unique id, else `tag:nth-of-type` steps from `html`), the classes or style, and its box in image px. They are written to the shot's manifest entry as `composition: { library, gaps, special, omitted? }` (absent for any other project; a manifest written before the field existed reads the same as one without it) and uploaded with the shot. A shot keeps at most 500 findings (special cases first) and `omitted` counts the rest; the lists say how many were not kept. A selector, class, style or reason longer than 500 characters is cut to 500 with "…".
- The run writes `gaps.json` and `gaps.html` beside the manifest and prints `gaps: N styled outside the library, M special case(s): file://…`. Gaps are grouped across routes by what they add (the same stray class on five routes is one group), each group with a "not from <library>: …" line (the `reason` field of the group in `gaps.json`; only the DOM was read, so it says what is on the element, not what the library lacks) and a crop of each place (never scaled up more than six times); special cases are listed with their reasons. The list is a file: nothing was sent anywhere.
- On the server the shot page lists "<name> gaps on Branch" and "Special cases on Branch" full width under the shot and draws their boxes on the branch, on a new shot too (placed on the image's own size): gaps in amber, special cases dashed in violet, the same colours as `gaps.html`. The boxes have their own "Composition" toggle and a legend, hovering a box lights its row and the other way round, and the build page's shot card says how many gaps the shot has.
- **What the walk cannot see:** stylesheet rules that style an element by tag, id or attribute rather than class (a global `a { … }` is invisible); classes the library builds at run time from pieces (`` `text-${tone}` ``), which never appear whole in its JS and so read as the app's; any string in the library's JS that happens to look like classes (it counts as the library's); a library string that a class merger (`tailwind-merge`) or a conditional rewrote on the element, so no whole string is on it (its classes read as the app's); an app's inline style on a library element for a property any library component sets (the set is package-wide, not per component, so it passes); a library root whose only library string is one class (it reads as the app's), and a hand-built element whose classes are exactly one of the library's one-class strings (it passes); pseudo-elements, and anything drawn in a canvas, an iframe or a closed shadow root.

### Accessibility checks: violations that are new on Branch

`"a11y": true` in the config scans each page with [axe-core](https://github.com/dequelabs/axe-core) (MPL-2.0, used unmodified as an npm dependency) once the page has settled and the shot is taken, so the scan cannot change the PNG. Off by default: with it off nothing runs, the manifest has no `a11y`, and no report says anything about accessibility.

```json
{ "a11y": true }
```

- It runs the WCAG 2.0, 2.1 and 2.2 level A and AA rules and keeps the violations only (not "incomplete" or "passed"). axe is evaluated through the browser's debugging protocol, so a page's Content-Security-Policy does not block it, and the page is not sent anywhere. A scan that fails or exceeds 20 s fails the shot like a capture error; it is never skipped silently. With `stabilise.timers` the page clock is let run again for the scan, after the shot.
- Each violation is `{ rule, impact, help, selector }`: axe's rule id, its impact (`minor`, `moderate`, `serious`, `critical` or null), the rule's one-line help and axe's path to the element (frames joined with ` >> `). They are written to the shot's manifest entry as `a11y: { violations, omitted? }` and uploaded with the shot. A shot keeps at most 200 violations and `omitted` counts the rest; a selector or help text longer than 500 characters is cut. A shot that was not scanned has no `a11y`, which is not the same as `{ "violations": [] }`.
- **New on Branch** is a violation (the same rule on the same selector) that is on Branch's scan and not on the baseline's. `compare` reads it from the two manifests: stdout gains `a11y: N new on Branch in M of K scanned shots` and up to 10 lines `  name (browser WxH): rule (impact) on selector: help`, then `a11y: N shots have no Main scan, so none of their violations is called new` when Main was not scanned, and a note when a scan kept only its first violations. `index.html` has an "Accessibility" section per shot with "New on Branch" and "Already on Main". A run where no shot was scanned prints nothing about it.
- **It never changes an exit code.** `compare` still exits 0 for a viewer and `check` still exits 1 only on new design-system violations or a failed run; there is no flag that makes accessibility fail a run.
- On the server the shot page lists the shot's violations that are new against the baseline it was diffed against, with the ones already there folded below, and the build page's shot card gives the count. A baseline that was not scanned calls nothing new. The baseline is the shot's own (the branch's previous shot when there is one), so a violation introduced earlier on the branch reads as already there. The violations are stored per shot in `snapshots.a11y`, shown only, and decide no review state.

### Layout metrics per shot

`"metrics": true` in the config writes, beside each shot's PNG, a `<route>/<variant>.metrics.json`: the box, padding, gap, font and colours of every element that carries a `data-part="<name>"` attribute, read from the settled page at the moment of the shot ([docs/metrics.md](metrics.md) is the file's contract: units, origin, rounding, duplicate names, size cap). Off by default: with it off nothing is read, the manifest has no `metrics` and the PNGs, stdout and upload payloads are exactly as before.

```html
<button data-part="submit">Pay</button>
```

- The read happens after the shot, so it cannot change the PNG. It reads the boxes in CSS px from the first `[data-part]` element's corner, never device pixels. A page with no `[data-part]` element writes no file and the shot has no `metrics`.
- The file is carried as the manifest entry's optional `metrics` (its path under the shot dir). `upload` sends it with the shot, and the server keeps it with the shot; a shot without one is as it was. A manifest whose `metrics` file is missing or malformed is a usage error naming it.
- The same applies to Storybook stories (they are routes), and `snapshot(page, name, { metrics: true })` in `@slashsuite/pixelslash-playwright` writes the file for one shot.
- It never changes an exit code or a diff: the file is stored and shown, and compared only by [`pixelslash parity`](#parity-between-twins), which has its own exit code.

## Snapshots from your own Playwright tests

`@slashsuite/pixelslash-playwright` (`packages/playwright`; on npm, `npm install -D @slashsuite/pixelslash-playwright`) is for a team that already takes screenshots in its own Playwright suite and wants them reviewed without our capture image. `snapshot(page, name, opts)` shoots the page into a shot dir that `pixelslash upload` takes as it is, and measures the boxes to ignore at the moment of the shot: a PNG has no DOM, so "ignore this element" has to travel with it.

```ts
import { test } from "@playwright/test";
import { snapshot } from "@slashsuite/pixelslash-playwright";

test("watch page", async ({ page }) => {
  await page.goto("/watch/42");
  await snapshot(page, "watch", { ignore: [".player", ".live-count"], redact: [".email"], tags: ["video"] });
});
```

```bash
npx playwright test
pixelslash upload pixelslash-snapshots --server URL
```

- Options: `ignore` and `redact` (selectors), `variant` (default `<width>x<height>-<theme>`), `tags`, `fullPage` (default `true`), `dir` (default `PIXELSLASH_SNAPSHOT_DIR`, else `pixelslash-snapshots` in the working dir) and `timeoutMs` (default 8000). It returns the manifest entry it wrote.
- Before the shot it waits for the same settle as `capture` (fonts, every image loaded and decoded with lazy ones made eager, the network, two frames), bounded by `timeoutMs`; a page that never settles fails the test. The one difference is the network wait: it keeps Playwright's network-idle window (500ms with no connection open) for the network wait: the test navigated the page before `snapshot` was called, so requests it started earlier cannot be counted, and only that window can tell they are done. The shot is taken with animations disabled and the caret hidden.
- `ignore` is measured as `capture` measures it: every match of every selector, plus every `[data-pixelslash-ignore]` element, as boxes in image px (scaled by the page's device pixel ratio, from the top of the document for a full-page shot and from the viewport otherwise, clipped to the image). The pixels stay in the PNG. A selector that matches nothing warns. `redact` is painted over in `#FF00FF` before the PNG is written, so what it covered never leaves the machine.
- Each call writes `<name>/<variant>.png` and adds its entry to `manifest.json` (version 1, the format in [Snapshot capture](#snapshot-capture-the-pinned-image)); a rerun of the same shot replaces its entry. Two variants with the same name, viewport and theme are the same shot to the server, so the second is refused: give them different names. Parallel workers share the dir: the manifest is written under a lock. The dir is not cleared, so remove it before a run, or a test you deleted still uploads its last shot.
- The browser must be a launched chromium with a fixed viewport; anything else throws. The theme is what the page reports for `prefers-color-scheme`.
- The fingerprint is `bare` outside our image (its digest inside it), the chromium version and the font-set hash. A server compares only equal fingerprints, so keep baselines and branches on the same machine image; `compare` and `check` warn and diff anyway.
- What it cannot do from inside your test, and `capture` does: launch chromium with `--force-color-profile=srgb --font-render-hinting=none`, pin the clock and stop page timers, and fix the fonts. The flags go in your config's `launchOptions.args`; the fonts are the image's job. To pin the clock as `capture` does, before `goto`:

  ```ts
  import { keepNativeRaf } from "@slashsuite/pixelslash-playwright";

  await page.addInitScript(keepNativeRaf); // the settle waits on real frames; a paused clock has none
  await page.clock.install({ time });
  await page.clock.pauseAt(time);
  ```

  Skip `keepNativeRaf` and a paused clock fails every `snapshot` on its settle. `page.clock.setFixedTime(time)` instead pins only `Date` and leaves timers running.
- It runs on plain Node (20 or newer) under `npx playwright test`: the shipped bundle has the few engine pieces it needs inlined and calls no Bun API (a test builds it and fails if one appears, and runs it under Node and Bun to check the ignore and redact boxes come out the same). `@playwright/test` (1.40 or newer) is its only peer. `pixelslash upload` is the CLI's, and the CLI is a Bun program, so Bun is needed on the machine that uploads, not on the one that runs the tests. `examples/playwright-node` is a project outside the workspace that installs the packed tarballs of both; `bun scripts/check-example.ts` runs it as CI does, with no `bun` on `PATH` for the test step, then uploads the dir it wrote to a stub server.

## Snapshots from PNGs you already have

`pixelslash import` turns a dir of PNGs from any screenshot tool (Cypress, a Playwright script, a native app) into a shot dir that `pixelslash upload` and `pixelslash compare` take, so the server does not have to be fed by `capture`.

```bash
pixelslash import PNG_DIR [--out DIR] [--viewport WxH] [--theme light|dark] [--renderer LABEL]
                           [--platform web|android|ios --device LABEL --scale N]
pixelslash upload DIR --server URL
```

- Every `.png` under `PNG_DIR`, at any depth, is one shot. Its **name** is its path under `PNG_DIR` without the extension, `/`-separated: `home.png` is `home`, `billing/invoice.png` is `billing/invoice`. Other files are ignored. A file that is not a PNG, an empty dir and two PNGs with the same name are exit 2 with nothing written.
- The PNGs are copied into `--out` (default `pixelslash-snapshots`, like `capture`) next to a version 1 `manifest.json`. An `--out` that is, holds or sits inside `PNG_DIR` is refused. stdout is `pixelslash: N snapshots` and `manifest: PATH`; exit 0.
- Nothing is read from the shots, so the identity half that a screenshot tool knows and we do not is yours to give. `--viewport` (default `1280x720`) and `--theme` (default `light`) apply to **every** PNG: a shot is identified by name + browser + viewport + theme, and the viewport is the setting the page was shot at, not the image size (a full-page shot's height changes with the page, and must not turn every change into a new and a removed shot). A dir with both themes is two imports into two dirs. For web the browser is `chromium`, the only value `upload` accepts; a native import is identified by its platform and device instead (below).
- The fingerprint says the renderer is not ours: `{ "image": "external", "browser": LABEL, "fonts": "unknown" }`, where `--renderer` is the label (default `external`). A server compares only shots with equal fingerprints, so **change the label when you change the tool or its version**: the server then asks for a re-baseline instead of showing a wall of diffs that are the new renderer's; `compare` warns and diffs anyway. Keep the label stable otherwise. A native import adds `platform`, `device` and `scale` to the fingerprint (below), so a new device, emulator image or pixel ratio is a re-baseline the same way.
- Each entry has the engine's default diff options, no ignore areas and no tags. `path` holds the file's path; it is not uploaded.
- **Layout metrics.** A `<name>.metrics.json` beside `<name>.png` ([docs/metrics.md](metrics.md)) is checked, copied next to the PNG and named by the entry's `metrics`; stdout then gains `metrics: N`. A malformed file, or one with no PNG beside it, is exit 2 naming the file with nothing written. A dir with no metrics files imports exactly as before. This is how a native app's own emitter reaches the server.

### Native screenshots (Maestro)

`--platform android|ios` files the PNGs as native shots, for shots from [Maestro](https://maestro.dev) flows on an Android emulator or an iOS Simulator (any tool that writes PNGs works the same). `web` is the default and the same as giving no flag: a web import, its manifest and its stdout are exactly as before.

```bash
pixelslash import shots/android --platform android --device "Pixel 8 API 35" --scale 3 --out snaps/android
pixelslash import shots/ios     --platform ios     --device "iPhone 16 iOS 18.2" --scale 3 --out snaps/ios
pixelslash upload snaps/android --server URL
pixelslash compare snaps/android-main snaps/android-branch
```

- **`--device` is required** for a native platform: the label of the emulator or simulator image (`Pixel 8 API 35`, `iPhone 16 iOS 18.2`), 1 to 80 letters, digits, spaces or `_.()+,:/-`, starting with a letter or digit. **`--scale`** is the device pixel ratio (above 0), required too. `--device` and `--scale` without a native `--platform`, an unknown `--platform` value, a missing `--device` or `--scale`, or a label outside that set is exit 2 with nothing written.
- **Identity.** A native shot is identified by name + **platform + device** + viewport + theme. The device label is part of the key the way the browser is for web: two devices on one platform are two sets of shots that never diff against each other, and `compare` pairs only entries with the same platform and device. The server keeps the platform as `android` or `ios` (a web shot stays `linux`) and the device label in the column that holds a web shot's browser, so no index or constraint changed. The review UI and the API (`device`, `scale` on a shot) show a native shot as Platform + Device, never as a browser.
- **The viewport is logical, the scale is per shot.** `--viewport WxH` is the size in points or dp (`411x914`), as for web. Without it each PNG's viewport is its pixel size divided by `--scale`, rounded, and a `note:` line on stderr says so. stdout is unchanged.
- **A PNG whose size is not viewport × scale** (one rule): it is **accepted and filed as given**. The entry keeps the viewport and scale you gave, the PNG is kept as shot, and stderr gets `note: FILE: WxH px, but viewport … at scale N is WxH; filed as given`, naming both sizes. Real devices rarely divide evenly (a Pixel 8 at 2.625 is 1080×2400 for 411×914), so refusing would refuse the real shot. The diff only ever compares two PNGs, and when two shots of one identity differ in size the report names both sizes and diffs the overlap, as for web.
- **The fingerprint** is `{ "image": "external", "browser": LABEL, "fonts": "unknown", "platform", "device", "scale" }`, with `scale` as a string. A different device, emulator image or scale is therefore "fingerprints differ": the server asks for a re-baseline, and `compare` warns and diffs anyway. `--renderer` still works for the tool's own label.
- Where Maestro writes the PNGs: a `takeScreenshot: name` step in a flow writes `name.png`, the same on Android and iOS. `maestro test --test-output-dir DIR` (or `testOutputDir` in the workspace's `config.yaml`) chooses the dir; without it Maestro files the run under `~/.maestro/tests/<date>/`, and a relative `takeScreenshot` path resolves against the workspace root, so pass `--test-output-dir` and point `import` there ([Maestro's docs](https://docs.maestro.dev/cli/test-output-directory); the layout is Maestro's, so check it for your version). Use one dir per device so each import gets one `--device`. A path in the name (`billing/invoice`) becomes a subdir and so a `/`-separated shot name.

**Determinism checklist.** A native diff is only as steady as the shot. Before a baseline:

- **Status bar:** demo mode on both. Android: `adb shell settings put global sysui_demo_allowed 1`, then `adb shell am broadcast -a com.android.systemui.demo -e command enter` and the `clock` (`-e hhmm 1200`), `battery` (`-e level 100 -e plugged false`), `network` and `notifications` (`-e visible false`) commands. iOS: `xcrun simctl status_bar booted override --time 9:41 --batteryState charged --batteryLevel 100 --cellularBars 4 --wifiBars 3`.
- **A fixed clock** for anything the app draws from the time: the same fake date and time on every run, in the app or the device.
- **Animations off:** Android `adb shell settings put global window_animation_scale 0` (also `transition_animation_scale` and `animator_duration_scale`); iOS Reduce Motion on, and the app's own animations disabled in the test build.
- **Fonts loaded before the shot:** wait for the screen to settle (`assertVisible` on text that comes after the font and images are in) before `takeScreenshot`.
- **One fixed emulator image per baseline:** the same device, OS version, locale, font scale, display size and dark/light mode. Put what pins it in `--device` (`Pixel 8 API 35`). Changing the image is a re-baseline by design.

### Twins across platforms

Check which shots have a twin on the other platforms:

```sh
pixelslash build latest
# Button/loading dark has no android twin
# twins: 12 linked
```

A **twin** is the same shot name and theme on another platform (`web`, `android` or `ios`): `Button/primary` dark on the web and `Button/primary` dark on a Pixel. The key is **name + theme** and nothing else. The viewport and the device are not part of it, so a web shot at 1280×720 and an android shot on a Pixel 8 are twins; when a side holds several shots under the key (two viewports, two devices) every one is listed. Linking is a read: it changes no shot's identity, fingerprint or diff, compares nothing, and sets no exit code. [`pixelslash parity`](#parity-between-twins) is what compares the layout metrics of a pair.

For a build, each platform other than the shot's own is looked up in this order, and the first source that holds that platform wins:

1. **The same build.** Its own shots on that platform.
2. **A twin project's build at the same commit.** When the project links a twin project (below): that project's newest build with the same commit sha that was diffed (`changes`, `passed` or `failed`). The source reads `same commit 1a2b3c4`.
3. **Baselines.** The current accepted baselines of the project and its twin project for that platform: for each name, theme, device and viewport the newest shot that is accepted (its build passed, or it was accepted in review). The source reads `baselines`.

A platform no source holds is not in play: a build with no other platform's shots anywhere has no twins, so its shots are not called unlinked, and a web-only project is read exactly as before.

- **Linked projects.** A project can name one **twin project** of the same org, for the common case of a web app and a native app that live in two projects. Set it on the project's settings page (Twin project, a select of the org's other projects) or with `PUT /api/v1/projects/:id/twin` and `{ "twin_project_id": "…" }` (`null` clears it). Only a member of the org can set it, a project of another org is a 400, and nothing is ever linked across orgs. A project's own CI token never reads its twin project's shots; a personal or org token does.
- **What a read returns.** `GET /api/v1/builds/:id` gains `twins`: `{ twin_project: { id, name } | null, linked: [entry], unlinked: [entry] }`. Each `entry` is a shot of the build: `snapshot_id`, `name`, `theme`, `platform`, `device`, `viewport`, `has_metrics` (it came with a [layout metrics file](metrics.md)) and `missing` (the platforms in play with no shot under the key; empty when linked), plus `twins`, each `{ snapshot_id, platform, device, viewport, project_id, project_name, build_id, source` (`build`, `commit` or `baselines`)`, source_label, commit_sha, has_metrics }`. `linked` holds the shots that have a twin on every platform in play, `unlinked` the rest; a partly linked shot is unlinked and still lists the twins it has. Each entry and twin also carries `stale` and `stale_cause` ([Stale twins](#stale-twins)). `twins` is absent on a build with none, and `pixelslash mcp`'s `get_build` returns it as sent.
- **At the CLI.** `pixelslash build ID` prints `Button/loading dark has no android twin` for each unlinked shot (`has no web or android twin` when two platforms are missing) and `twins: N linked`. `--json` carries the full `twins` section.
- **In the web app.** The shot side panel has a **Twins** row whose links go to each twin shot, labelled by platform and device (`android · Pixel 8 API 35`) and named with their source; the build page lists the **Unlinked** shots. Both also link to the [parity view](#parity-view) (**Compare platforms**).

### Stale twins

A web change that was accepted leaves its native twins behind. A native twin is **stale** when its web twin (same name and theme) had a change **accepted** (a reviewer's accept, or accept-all, on a `changed` shot) and nobody has since accepted a native shot of that key in a native build created after it. Nothing marks a twin fresh by hand: there is no dismiss, snooze or mark-fresh. A reviewer accepting the native shot in a later native build is the only way out.

- **What counts as the web change:** a `changed` web shot accepted by a person. A first baseline, an `unchanged` web shot and a main build's auto-accept do not make anything stale. A key with no native twin is `unlinked` (above), never stale.
- **What clears it:** an `android` or `ios` shot of that key, accepted by a reviewer (not auto-accepted, not carried) in a native build created after the web change was accepted and diffed (`changes`, `passed` or `failed`).
- **It is derived on read**, from the reviews, in one function (`apps/web/src/db/stale.ts`); it works inside one project and across a linked [twin project](#twins-across-platforms). It never blocks a web build, `parity --build` or `pixelslash build`.
- **Reviewing a stale shot.** In a native build made after the web change, a stale key's native shot that the diff found *unchanged* still waits for a reviewer: it counts toward `to_review`, shows as needing review, and the shot carries `awaits_reason: "stale"`. The server records the web shot that made it stale on the new nullable column `snapshots.stale_of` when the diff runs (an additive migration: it is how an unchanged shot knows to hold a decision, which no other column says). Accepting it is the clearing review. A main build's auto-accept skips such a shot, so a default branch cannot clear a stale twin by itself.
- **The cause** comes with each stale twin: the web shot, its build and project, who accepted it and when.
- **Reads.** `GET /api/v1/projects/:id/stale[?platform=android|ios]` lists the project's stale twins (below). A build's `twins` section marks each entry and twin `stale: true` with `stale_cause` (`null` when fresh). `pixelslash status` prints one sentence per stale twin of the build it reads; `pixelslash mcp`'s `list_stale` returns the list; the project page has a **Stale** list; the shot side panel's **Twins** row shows a `stale` badge.
- **The sentence** is `Button/md-primary dark on android is stale: web changed in build <link>, accepted by <name> <date>`.

`GET /api/v1/projects/:id/stale` answers `{ stale: [item], next_cursor: null }`, ordered by name, theme and platform. An `item` is `{ name, theme, platform, sentence, cause, shots }`: `cause` is `{ snapshot_id, build_id, project_id, project_name, accepted_by, accepted_at }` (the web snapshot and who accepted it), and `shots` the native shots of that key still stale, each `{ snapshot_id, build_id, project_id, device, viewport }`. With `?platform=` the reply also carries `baselines: { platform, linked: [entry] }`, the accepted baseline pairs of web and that platform in a build's `twins.linked` shape; `parity --release` reads it. A `platform` other than `android` or `ios` is a 400.

### Parity between twins

Compare the layout of two platforms, then fail CI on drift:

```sh
pixelslash parity --build ID
# parity: 12 pairs, 1 with drift, 3 not measured   (exit 8)
```

`pixelslash parity --build ID` compares the [layout metrics](metrics.md) of every twin pair in a build, the same shot name and theme on two platforms ([Twins across platforms](#twins-across-platforms)), and exits 8 when one drifts. The server and token resolve as for `build`; `--build` is required.

- **What it prints:** one line per shot with drift, then what was not measured, then stale declarations, then a count: `Button/md-primary dark: button gap 8 web vs 6 android`, `parity: 12 pairs, 1 with drift, 3 not measured`. A build with no twins prints `parity: no twins`. When a name and theme has several pairs (two viewports, two devices) each line says which shots. `--json` prints the full result: every pair with both shot ids, the scale each side used, the tolerance, the mismatches with both values, and `stale_declarations`.
- **What it compares:** parts by name; lengths within `max(1/scale)` logical px; font size and weight exactly; colours as exact hex, unless the manifest allows the pair. A field either side did not measure is skipped, never read as zero. The rules and the manifest are in [Parity](metrics.md#parity).
- **`--manifest PATH`** names the parity manifest, `pixelslash.parity.json` in the working directory by default when it exists. With none, there are no allowances.
- **A pair where either side has no metrics file is `not measured`:** listed and counted, never drift. Shots with no twin are not parity's business.
- **Exit codes:** 0 no drift (not measured and stale declarations do not fail it), **8** drift, 2 a usage error or a malformed manifest (it names the file and the field), 3 the server did not give what was asked, 7 a crash. It never exits 1.
- **From your agent:** `get_parity` ([the tools](#your-coding-agent-pixelslash-mcp)) returns the `--json` result.

### Release check

`pixelslash parity --release android|ios` asks whether a platform is safe to ship against the web: every native twin is fresh, and the accepted baselines still agree. It exits **8** on any [stale twin](#stale-twins) on the platform or any drifting baseline twin pair, else 0.

- **What it checks:** the project's stale twins on that platform (`GET /api/v1/projects/:id/stale?platform=…`, which includes a linked twin project), and every twin pair of the accepted baselines (web against that platform), compared exactly as `parity --build` compares them, with the same `--manifest`. A pair where a side has no metrics file is not measured: counted apart, never drift.
- **What it prints:** a sentence per stale twin, a line per drifting pair, any stale declarations, then a count: `release android: 2 stale, 1 drifting, 40 pairs checked` (`pairs checked` are the pairs that were measured). The server, token and project resolve as for `build` (`--project` as in [Resolution order](#signing-in-and-reading-builds)).
- **`--json`** prints one object: `release` (the platform), `project`, `manifest`, `ok`, `exit_code`, `stale`, `drifting`, `pairs_checked`, `not_measured`, `findings` (one entry per reason it fails: `{ kind: "stale", name, theme, platform, sentence, cause }` or `{ kind: "drift", name, theme, platform, sentence, mismatches }`), `stale_twins` (each `{ name, theme, platform, sentence, cause, shots }` as the API sends it), `results` (the pairs, as in `parity --build --json`) and `stale_declarations`.
- **Exit codes:** 0 clean, **8** stale or drifting, 2 a usage error (`--release` with `--build` is exit 2, as is a platform other than `android` or `ios` or a malformed manifest), 3 the server did not give what was asked, 7 a crash. It never exits 1.
- **Separate twin projects need a personal or org token.** A project's own CI token reaches its own project only (see Linked projects), so under one a web project in another project is not read and its changes are not seen. Run the release check with a personal or org token when web and native are two projects.
- **It is a check, not a gate on the build:** a stale twin never fails `pixelslash build`, `parity --build` or a web upload.

### Parity view

The **parity view** shows one shot key (name + theme) of a build on web, android and ios side by side: `/projects/:id/builds/:id/parity?name=…&theme=…`, reached from the shot side panel's Twins row and from each entry of the build's **Unlinked** list (**Compare platforms**). It is a read: it stores nothing and no status, exit code, commit status, PR comment or count depends on it.

- **Columns.** Web, android and ios, in that order. The shots are the [twins](#twins-across-platforms) of the build, found by the same pairing (the build, then a twin project's build at the same commit, then baselines), never a second one. A column is headed with platform, device, scale and the build or baseline it came from, and links to that shot's review page. Several shots on one side get one column each. A platform with no shot keeps its column and says `no android twin` (the words of the Unlinked list). A [stale](#stale-twins) native column carries the `stale` badge and its reason.
- **One physical size.** Each shot is shown at its pixels divided by its scale (`scale` is the device pixel ratio the upload recorded; a shot with none counts as `1x` and says `(not recorded)`), so a 3x shot and a 1x shot of one screen are the same size on the page.
- **Metrics.** The mismatches of [`pixelslash parity`](#parity-between-twins), as the same sentences, one list per pair of columns (`compareParity` over the stored [metrics files](metrics.md)). A side with no metrics file reads `not measured`, never drift. The parity manifest is kept in the repo and the server has no copy, so the view says so in one line, applies no declarations, and shows the raw per-part numbers side by side; `pixelslash parity` (or `get_parity`) gives the verdict, with declared differences listed as declared.
- **Similarity hint.** Each native column shows a score against the web column, `similarity 0.93, a hint: fonts render differently by design`. It is the structural similarity of the two shots after both are reduced to the same logical-pixel grid over the rectangle they share (`packages/engine/src/similarity.ts`, no dependency). It is a hint to look at a column, never a verdict: a pair it cannot score (no web shot, a PNG that does not decode, no overlap) says `no score`, not 0. Nothing is pixel-diffed across platforms or painted as changed.
- **The read.** `GET /api/v1/builds/:id/parity?name=…&theme=…` (both required; 404 when the build holds no shot under the key) answers `{ name, theme, columns, metrics, web_url }`. A `columns` item is `{ kind: "missing", platform, line }` or `{ kind: "shot", platform, device, viewport, label, snapshot_id, build_id, project_id, project_name, source, source_label, commit_sha, scale, size, physical_size, image_url, has_metrics, stale, stale_cause, similarity }`, where `similarity` is `null` on a web column and otherwise `{ against_snapshot_id, score, text }` (`score` is `null` when unscored). `image_url` is signed and expires. `metrics` is `{ manifest, notice, pairs, raw_columns, raw }`: `manifest` is false (no manifest applied) with the `notice` line; each of `pairs` is `{ a, b, status, lacks, mismatches, declared, tolerance }` with `status` `clean`, `drift` or `not_measured`; `raw_columns` and `raw` are the per-part numbers. A CI token reads its own project only, as on the build read.
- **From your agent:** `get_parity_view` ([the tools](#your-coding-agent-pixelslash-mcp)) returns the same read. There is no CLI command for it.

## Comparing a walkthrough

```bash
pixelslash install-browser chromium
pixelslash walkthrough cart.ts --live http://localhost:4100 --local http://localhost:4200 --out cart-review
```

Use Playwright's Chromium and FFmpeg video encoder (installed with the browser).
Start both apps first. The output directory must be new and defaults to
`pixelslash-walkthrough`. Run only trusted local scripts. Bun imports the file
with your account's file, environment and network access.

```ts
export default async function ({ page, baseURL, step }) {
  await page.clock.setFixedTime(new Date("2026-01-01T12:00:00Z"));
  await page.goto(baseURL);
  await step(page, "Cart");
  await page.getByRole("button", { name: "Checkout" }).click();
  await step(page, "Checkout");
}
```

The function runs twice, first on Main and then on Branch, in separate
1280 by 720 Chromium contexts. Seed the same cart before each run, stub
services with `page.route` and wait for visible outcomes before each checkpoint.
Keep mutable state inside the function. Await each `step(page, name)` in order.
The supplied helper is also exported by `@slashsuite/pixelslash-playwright`.
Names must be nonblank, unique and identical in order across runs.

Open either printed path locally. Keep `report.html` with its directory for large
runs. To move just one file, copy `report-standalone.html`. It embeds both videos
and all checkpoint and diff PNGs. A video over 50 MB prints a warning and is
still included.

The default Side by side view shows Before (Main) and After (Branch). Play or
pause both together, or use either player's controls. The URL fragment saves
the selected step and view, for example `#step=2&view=side`. The status line names
the selected step, its result and both times. Select a step to pause each
recording near its settled viewport PNG. Each manifest records seconds from page creation using the host's
monotonic clock, independent of the page clock. Video positions are approximate.
Only checkpoint PNGs are pixel-diffed. Review motion between checkpoints by eye.
Changes exit 0, recording or script failures and step mismatches exit 1, and
invalid arguments exit 2.

PixelSlash uploads nothing.
WebM recordings include everything visible between steps, including transient
personal data. Use synthetic accounts and inspect recordings before sharing.
Delete the directory to remove the local report, recordings and checkpoints.

## Comparing two snapshot dirs

`pixelslash compare` is pair mode for two `capture` outputs: Main's shot dir against Branch's, on this machine, with no design system and no server.

```bash
pixelslash compare MAIN_DIR BRANCH_DIR [--out DIR] [--json]
```

- Each dir is a `manifest.json` and the PNGs it names, checked before anything is diffed. Entries are matched by **name + platform + browser (or device) + viewport + theme**, the same identity a server uses. An entry without a platform in its manifest (every manifest before native shots) is `web`, which a server stores as `linux`; a native entry's device takes the browser's place, so two dirs of shots from different devices pair nothing: each side's shots are `new` and `removed`.
- Each matched pair goes through the engine's pair diff with the **Branch** entry's resolved `diff` options (what the server does: the new shot's options decide) and the **union** of both entries' `ignore` boxes (also the server's rule, so an element that moved is covered at its old and its new place). Note this is wider than "the Branch manifest's ignore boxes" alone.
- A shot only on Branch is **new**; one only on Main is **removed**; neither is diffed. A new shot is still shown: its PNG is copied to `branch.png` in its own dir under `--out`, the report shows it under "New on Branch", and its accessibility scan, when the capture ran one, is reported as for any other shot. A matched pair the diff calls not changed is **unchanged**.
- `--out/index.html` states the counts (`N changed · N unchanged · N new · N removed`) and links one `report.html` per **changed** shot, which sits in its own dir under `--out` with `main.png`, `branch.png` and `diff.png`. A **new** shot's dir holds its `branch.png` alone. Unchanged shots get no files. Default `--out` is `pixelslash-compare`; it is not cleaned, so a re-run into the same dir leaves the old reports of shots that have since stopped changing. Use a fresh dir. An `--out` that is, holds or sits inside either shot dir is refused.
- If a pair's fingerprints differ (image, browser or fonts), `compare` warns on stderr by name and **still diffs**; the index says so at the top, since the pixels then mix a real change with a different renderer. A server would instead ask for a re-baseline.
- stdout is `pixelslash: N changed, N unchanged, N new, N removed` (unchanged byte for byte, so a script can parse it), then the names: a `changed:`, a `new:` and a `removed:` group, each name indented two spaces as `name (browser WxH)` (`name (android · Pixel 8 API 35 WxH)` for a native shot) (`prefers: dark` is added when the compare varied the scheme), at most 10 per group and then `  +N more`. A `new:` name is followed by where its shot is (`  home (chromium 1280x720): file://…/home/chromium-1280x720-light/branch.png`). A group with nothing in it is not printed, unchanged shots are never listed, and a run where nothing moved prints the counts line alone. Then `fingerprint: N differ (diffed anyway)` when any differ, then `report: file://…/index.html`. The top of `index.html` lists the same three groups uncapped, each name linking to its entry further down the page. Exit 0 whether or not anything changed: a CI gate reads `--json`. Exit 2 on a missing dir or manifest, a bad manifest or a file that is not a PNG, a missing argument, or an overlapping `--out`.
- `--json` prints one JSON object on stdout in place of those lines: `counts` (`changed`, `unchanged`, `new`, `removed`, `notCompared`, `mismatched`), `report` (the index's path), the `changed`, `new`, `removed` and `notCompared` entries, and `timings` (each stage's time, as in `capture --json`). The exit codes are the same. A gate fails a job when `counts.changed + counts.new + counts.removed` is not 0 ([the CI pages](ci/github-actions.md) have the script).
- **A shot the diff cannot measure is `not compared`, never unchanged** (PS-223). The run goes on: the counts line gains `, N not compared`, a `not compared: name (browser WxH): <error>` line names each shot, `index.html` lists them under "Not compared" with the error, and the other shots are reported as usual. Then, after the `report:` line, stderr gets the `FAILED` line (see [Exit codes](#exit-codes-and-the-failed-line)) and the exit is **7**. A file that is a PNG by its header but will not decode is such a shot.

## Feature mode: `pixelslash dev`

`pixelslash dev` is a fast local loop for one page or component while you build it: every save re-captures the target and diffs it with the previous iteration. Nothing is uploaded, and nothing is written to a server.

```bash
pixelslash dev [TARGET | --url URL] [--viewport WxH|NAME] [--theme light|dark] [--watch PATH]... [--against main|previous] [--judge [--ds DIR]] [--refresh-refs] [--figma-token-path PATH] [--once] [--json] [--config FILE] [--server URL] [--token-path PATH] [--project ID|NAME] [--base BRANCH]
pixelslash dev latest [TARGET] [--json]
pixelslash dev pin [ID] [--json] · pixelslash dev unpin [ID] [--json]
pixelslash dev spec [TARGET] [--json] [--refresh-refs] [--viewport WxH|NAME] [--theme light|dark] [--figma-token-path PATH] [--config FILE]
```

- **Target.** `TARGET` is a route or story name in the config; `--url URL` shoots a bare page with the config's variants, or the defaults when there is no config. Every variant runs unless `--viewport` (a `WxH` or a variant name) or `--theme` narrows them. The app must already be up: `dev` ignores the config's `start`, and a URL that does not answer is exit 2 with `is not answering …; pixelslash dev does not start a dev server`.
- **Watching.** The git working tree, minus what git ignores and minus `.pixelslash/`, or only the paths given with `--watch` (repeatable or comma-separated). A burst of saves is debounced into one run; a save during a run queues exactly one more. Each run waits for the page to settle as `capture` does. A directory created after `dev` starts is not watched until the next start.
- **Speed.** The browser stays open between runs. Every run prints one line, with the page's settle time apart from ours:

  ```text
  #3 vs #2: 3 regions changed · 412 px · ours 0.9 s · settle 1.4 s · http://127.0.0.1:PORT
  ```

- **Keys.** `r` run now · `p` pin the latest iteration · `u` unpin · `m` toggle main / previous · `f` refetch the Figma refs · `q` quit.
- **What a run is compared with.** By default the previous iteration; while an iteration is pinned, the newest pin. `--against main` (or `m`) compares with the baselines the server would pick for this checkout, through the same read-only `POST /api/v1/baselines` that `check` uses, as whoever `pixelslash login` or `PIXELSLASH_TOKEN` is. Without credentials it says `no credentials for main's baselines (…)` and stays on the previous iteration.
- **Judge.** `--judge --ds DIR` runs the design-system judge on each iteration after its diff is shown. On a target with a spec or refs (below), `--judge` also shows the local judge model the shot, the reference and the spec, and it lists how the shot differs, each with a box on the shot, numbered on the live page; `--ds` is then optional. The list is descriptions, never a pass, a fail or a score. With no judge available it prints `skip: no judge` and invents nothing.
- **Live page.** `http://127.0.0.1:PORT` (bound to loopback only) shows the shots, the diff, the comparison image, the timeline of iterations, the pins, the judge's notes and the feature section (below), and updates itself after each run. Its buttons send a header a page from another origin cannot, so another site cannot pin or run.
- **Storage.** Iterations and pins live in `.pixelslash/dev/` at the worktree root, which ignores itself (`dev` writes a `*` into `.pixelslash/dev/.gitignore`; your own `.gitignore` is not touched), and they survive a restart. The store is capped at 200 MB: past it the oldest iterations go first, never a pin, the newest, or what the newest was compared with.
- **One session per worktree.** A second `pixelslash dev` in the same worktree attaches to the first: it prints the live page and follows its runs, and `q` leaves it without stopping the session. `dev --once` on a different target than the session's is exit 2, rather than returning the other page's result. A lock whose process is gone, or whose page refuses the connection, is taken over; a live process whose page is only slow (no answer in 2 s) keeps its lock. If two `dev` runs race for a stale lock and neither ends up holding it, the loser exits 1 with a message to retry, rather than attaching to itself.
- **Without the terminal.** `dev --once --json` runs one iteration and prints `{ uploaded: false, page, id, target, against, note, counts, regions, changedPixels, timings: { totalMs, settleMs, oursMs }, shots, judge, differences }`, where each shot names its PNG and diff files, and `differences` is the judge's list (`{ status, items: [{ n, name, shot, ref, area: { x, y, width, height }, what }] }`) when `--judge` ran on a feature; with a session live it asks that session to run (no second browser) and prints its iteration with the session's `page`. `dev latest [--json]` prints the latest iteration, and `dev pin|unpin [ID] [--json]` pin or unpin one (the latest by default), live session or not.
- Exit 0 on a run, changed or not, and whatever the judge listed. Exit 2 on a usage error or a down URL. Exit 1 when a `--once` run fails (the capture, or main's baselines not reachable), and from `latest`, `pin` or `unpin` when there is nothing to show or change. In the live loop a failed run is printed and the loop carries on.

### A feature's spec and references

A target can name what it is being built against: a markdown spec, and reference images, each a PNG in the repo or a Figma frame. They go in the config under `features`, keyed by the route or story name:

```json
{
  "features": {
    "cart": {
      "spec": "docs/cart.md",
      "refs": [
        "design/cart.png",
        { "src": "https://www.figma.com/design/KEY/Shop?node-id=12-34", "viewport": "mobile" },
        { "src": "design/cart-dark.png", "theme": "dark" }
      ]
    }
  }
}
```

- **`spec`** is a `.md` path, and **`refs`** is a list of `.png` paths or Figma frame URLs (with a `node-id`), either bare or as `{ src, viewport?, theme? }`. Paths are relative to the config file. A ref with `viewport` (a `WxH` or a variant name) or `theme` applies only to the shots of that variant; one without applies to every variant. A bad key, path or URL fails at load and names the key (`features.cart.refs[1].src …`), and a file that is not there also names the config it was read from. PixelSlash reads the spec and the PNGs and never writes them; the spec is read again on each run, so editing it shows at once.
- **Figma refs** are rendered through the Figma API at the variant's width times `deviceScaleFactor`, and cached in `.pixelslash/dev/refs/`. They are fetched once, then again only on `f` or `--refresh-refs`, never on a save. The token comes from `FIGMA_TOKEN` or `--figma-token-path PATH`, never from git. Without one, that ref prints `skip: no figma token (URL)` and everything else carries on; an earlier render in the cache still stands. A Figma ref is the only thing in feature mode that touches the network; `--judge` sends the shot, the reference and the spec to the local model on this machine.
- **The live page** gets a Feature section: per shot, the reference and the current shot side by side; the two overlaid, with a slider that fades the reference over the shot (onion skin); and the spec text. Both sizes are stated, and when they differ the overlay is only the overlapping rectangle from the top left, and the page says so. With `--judge`, the differences are numbered boxes on the shot with a list beside it.
- **What it does not claim.** Nothing is measured against a reference: there is no match percentage, no score and no pass or fail, on the page, in the terminal or in the JSON. A mock-up is not a baseline, so the overlay is for looking and the judge's list is for reading. The pixel diff stays between iterations (or main), as above.
- **`dev spec [TARGET] [--json]`** prints the spec and the refs without a run. `--json` is `{ target, spec: { path, text }, refs: [{ index, kind, source, variant, viewport, theme, file, size, skip, image }] }`, where `image` is the ref inline as a `data:image/png;base64,…` URL, scaled down to at most 1024 px wide, so an agent can look at it without opening a file. `TARGET` may be left out when the config has one feature.
- Nothing is uploaded, and the server never sees the spec or the refs. They do not leave the machine: with `--judge`, they go to the local model on this machine.

## Signing in and reading builds

Sign in once, then read your builds from the terminal. In CI, pass the token in the environment instead:

```sh
PIXELSLASH_SERVER=https://ps.example PIXELSLASH_TOKEN=psci_… pixelslash whoami
pixelslash builds --limit 5
```

Every remote command, with every flag:

The remote commands talk to a server's [API](#api) as one token. They read; only `upload` sends page shots, and only `flake --resolve` changes anything else.

```bash
pixelslash login [--server URL] [--config FILE]
pixelslash logout [--server URL] [--config FILE]
pixelslash whoami [--server URL] [--token-path PATH] [--config FILE] [--json]
pixelslash builds [--subproject NAME] [--branch NAME] [--limit N] [--server URL] [--token-path PATH] [--project ID|NAME] [--config FILE] [--json]
pixelslash build ID|latest [--branch NAME] [--server URL] [--token-path PATH] [--project ID|NAME] [--config FILE] [--json]
pixelslash status [--build ID | --commit SHA | --branch NAME] [--dir DIR] [--wait [--timeout DURATION] [--interval DURATION]] [--server URL] [--token-path PATH] [--project ID|NAME] [--config FILE] [--json]
pixelslash parity --build ID [--manifest PATH] [--server URL] [--token-path PATH] [--project ID|NAME] [--config FILE] [--json]
pixelslash parity --release android|ios [--project ID|NAME] [--manifest PATH] [--server URL] [--token-path PATH] [--config FILE] [--json]
pixelslash flakes [--server URL] [--token-path PATH] [--project ID|NAME] [--subproject NAME] [--config FILE] [--json]
pixelslash org create NAME [--server URL] [--token-path PATH] [--config FILE] [--json]
pixelslash project create NAME [--org NAME] [--parent PROJECT] [--server URL] [--token-path PATH] [--config FILE] [--json]
pixelslash project list [--server URL] [--token-path PATH] [--config FILE] [--json]
pixelslash flake ID [--runs N] [--out DIR] [--write | --suggest] [--resolve [--note TEXT]] [--json] [--server URL] [--token-path PATH] [--project ID|NAME] [--subproject NAME] [--config FILE]
pixelslash mcp [--server URL] [--token-path PATH] [--project ID|NAME] [--config FILE] [--base BRANCH] [--figma-token-path PATH]
pixelslash --version
```

- `login` asks for a personal token (`psu_…`; it prints where to make one: Settings → API tokens on the server, `<server>/settings`). On a terminal the token is read with echo off; otherwise it is the first line of stdin (`pixelslash login --server URL < token-file`). It checks the token with `GET /api/v1/me`, then stores it. A CI token (`psci_…` or an org token `psorg_…`) is refused: CI passes its token by `PIXELSLASH_TOKEN` or `--token-path` instead. No token is ever printed.
- **The credential file** is `~/.config/pixelslash/credentials.json` (`$XDG_CONFIG_HOME/pixelslash/` when that is set), mode 0600 in a 0700 dir, one token per server: `{ "servers": { "https://ps.example": { "token": "psu_…" } } }`. `logout` removes the server's entry and does not revoke the token; revoke it on the settings page.
- `whoami` prints the server, where the token came from, and the user and their orgs (the orgs of the projects the token sees), `org token for ORG` with the projects it reaches, or `CI token for project …`. `--json` is `{ server, via, me, orgs }`, with `me` the `/api/v1/me` reply.
- `builds` lists the project's builds, newest first (`--limit` 1 to 100, the API's own default otherwise), as a table: id, branch, commit, status, the count to review, and when. `--subproject NAME` (an id or a name) lists that subproject's builds instead, with `--project` naming its top-level project: `pixelslash builds --project uislash --subproject storybook --json`. A subproject the token cannot see is exit 2, with the parent's subprojects listed. `build ID` prints one build, its counts, its web link and its shots; `build latest` is the project's newest build (on `--branch`, if given). When the build has [twins](#twins-across-platforms) it also prints one `NAME THEME has no PLATFORM twin` line per unlinked shot and a `twins: N linked` line; a build with no second platform prints nothing new. With `--json` both print the API's reply byte for byte, unchanged: pipe it to `jq`.
- `status` prints one build's link and where its review stands (`changes: 2 waiting · 1 accepted · 0 rejected`), then one `skipped flaky: <name> (WxH theme)` line per flaky shot the `skip` policy kept out of review, then one sentence per [stale twin](#stale-twins) in the build (`Button/md-primary dark on android is stale: web changed in build …`; it changes no exit code), and exits by the outcome (the table below). The build is `--build ID`; else the newest at a commit `--commit SHA` starts; else the newest on `--branch NAME`; else the one `upload` recorded in `DIR/build.json` (`--dir`, default `pixelslash-snapshots`) for this same server and the checked-out commit; else the newest at the checked-out commit. `--commit` and the commit fallback look among the project's newest 1000 builds (read 100 at a time); an older one is named with `--build`. Picking more than one is exit 2, and no build at the commit or on the branch is exit 3. `--json` prints the build read (`GET /api/v1/builds/:id`) as sent. See [Block CI on review](#block-ci-on-review) for `--wait`.
- `--version` prints `pixelslash <version>`, the version the User-Agent sends.

**Resolution order**, the same for every remote command, `upload` included:

1. **Token:** `--token-path` (a file), else `PIXELSLASH_TOKEN` (CI), else the credential `login` stored for the resolved server.
2. **Server:** `--server`, else `PIXELSLASH_SERVER`, else `upload.server` in the config (`--config`, or a `pixelslash.config.*` in the working dir).
3. **Project** (`builds`, `build latest`, `flakes`, `flake`, `upload` with a personal token): `--project` (an id, or a name the token sees once), else `upload.project` in the config, else the only project the token sees. More than one and none named is exit 2, listing them. `--project` names a top-level project only, and only top-level projects count for "the only one": a [subproject](#subprojects-one-project-several-kinds-of-shot) is named with `--subproject` under its project, and `--project` given a subproject is exit 2 with the flags that name it.

**Exit codes.** They are a contract: CI reads them, and none changes meaning.

| Code | Meaning |
| --- | --- |
| 0 | ok. For `status`: every changed shot accepted, or nothing changed. |
| 1 | **NEW design-system violations on Branch, or the run itself failed** (invariant 3): a capture that failed (a page that is down, a `start` command that died, a `setup` that threw), a Figma failure, a `dev` lock the run could not take, `upload`'s refused upload or a build the server `errored` (PS-228), and any server failure for `org create` or `project create` (including a refused token or an unreachable server). A pixel-only run that completes is 0, and a crash is 7, never 1. No other remote command uses 1. |
| 2 | A usage error: a bad flag or duration, no server, not logged in, no project picked, more than one build picked. |
| 3 | **The server did not give what was asked**: a refused, expired or revoked token (401), an id the token cannot reach (404), a server error, or a server that cannot be reached. For `org create` and `project create` these failures exit 1. For `status`, also a build that `errored`, a build status it does not know, and no build at the commit or branch. `install-browser` also exits 3 when the install fails. |
| 4 | `status`: a reviewer rejected a shot, so the build `failed`. |
| 5 | `status`: the build still waits, for processing or for review. Under `--wait`, still waiting at `--timeout`. |
| 6 | `flake`: the shot is still unstable here, some run differed from the first. Not 1, which means new violations or a failed run. |
| 7 | **An internal error: a bug in pixelslash**, never a problem with your page or your config. A crash in capture, compare, the report or upload, or a `compare` shot the diff could not measure. A runner that sees 7 must **escalate to the PixelSlash planner**, not retry and not read it as a visual result. |
| 8 | `parity`: a twin pair's layout metrics differ beyond tolerance and the manifest does not declare it ([Parity between twins](#parity-between-twins)); with `--release`, also a [stale twin](#stale-twins) on the platform ([Release check](#release-check)). Not 1, which means new violations or a failed run. |

### Exit codes and the `FAILED` line

A crash never exits 1. Any error `pixelslash` did not expect writes, to stderr and in this order:

```text
pixelslash: FAILED <command>: <stage>: <message>
nothing was uploaded            (or: upload incomplete: <n>/<m> shots sent)
a runner seeing exit 7 must escalate to the PixelSlash planner: this is a bug in pixelslash
<the stack>
```

The first line is one plain line to grep for. `<stage>` is the command's step that was running (`capture`, `compare` or `upload`); `check` and `dev` have none, so the line has no stage. The second line says what reached the server: `nothing was uploaded` before the build opened, `upload incomplete: 2/5 shots sent` after some PNGs went, `5/5 shots sent and finalised; the failure came after` when the crash came after finalise. Then exit **7**.

`upload` is stricter about its own failures: when the server refuses or cannot be reached, the **last two lines** of stderr are the upload line and `UPLOAD FAILED: <reason>`, nothing prints a build link, and the exit stays as above (1 for a refusal, 3 for a server that did not give what was asked). An upload stopped by a signal ends the same way, with the reason `stopped by SIGTERM` or `stopped by SIGINT` and exit **143** or **130**; when the build was already open, a line before the upload line says `pixelslash: build <id> is left unfinished`. Nothing is sent to the server on the way out, and a `SIGKILL` cannot be caught, so it prints nothing. The server ends an abandoned build as `errored` on its own sweep. A build the server could not measure (`errored` once finalise has given up resuming it) is an upload failure too (PS-228): the reason names the build and its page on that same line, and the exit is 1, never 0.

A shot the diff cannot decode is not a usage error either: `check` and `dev` used to exit 2 on it and now exit 7, since the PNG is one pixelslash wrote.

The client sends `User-Agent: pixelslash/<version>`.

### Error reporting (opt-in)

`pixelslash` reports its own crashes to Sentry **only when `PIXELSLASH_SENTRY_DSN` is set** in the
environment. Unset (the default) the Sentry SDK is never loaded and nothing goes over the network
for it. Set, it reports two things: a crash (the exit **7** path above) and an `UPLOAD FAILED`
path. It never reports a new-violations exit 1, a usage error or any other result of a page: those
are verdicts, not bugs.

```sh
export PIXELSLASH_SENTRY_DSN=https://<key>@<host>/<project>
export PIXELSLASH_SENTRY_ENVIRONMENT=ci
pixelslash capture
```

| Variable | Meaning |
| --- | --- |
| `PIXELSLASH_SENTRY_DSN` | The Sentry DSN to report to. Unset: no reporting. |
| `PIXELSLASH_SENTRY_ENVIRONMENT` | The environment tag. Default `cli`; `ci` is a good value in CI. |

The release is the CLI's own version. A report is the error's message, its stack, the release and
the environment: request and response bodies, cookies, tokens (upload, Figma, model keys), URL
query strings and any image or blob data are removed before it leaves the machine, and no shot is
ever attached.

## Your coding agent: `pixelslash mcp`

`pixelslash mcp` is a stdio [MCP](https://modelcontextprotocol.io) server, so the coding agent you already run can read PixelSlash (which builds have changes, what changed in a shot, which shots are flaky, what reviewers flagged), accept or reject a change for you, and drive feature mode in the worktree it was started in ([below](#feature-mode-from-your-agent)). Add it to Claude Code with:

```bash
claude mcp add pixelslash -- pixelslash mcp
```

```bash
pixelslash mcp [--server URL] [--token-path PATH] [--project ID|NAME] [--config FILE] [--base BRANCH] [--figma-token-path PATH]
```

It resolves the server, the token and the default project as every remote command does ([Resolution order](#signing-in-and-reading-builds)): run `pixelslash login` first, or give it `PIXELSLASH_TOKEN`. The server is resolved on each tool call, so a missing token or a server that is down is an error the agent reads in the tool's answer, not a server that fails to start. Each read tool is one `/api/v1` read, and its text is the API's reply as sent:

| Tool | Arguments | Reads |
| --- | --- | --- |
| `whoami` | n/a | `GET /api/v1/me`, with the server and where the token came from |
| `list_projects` | n/a | `GET /api/v1/projects` |
| `list_builds` | `project?`, `branch?`, `status?`, `limit?`, `cursor?` | `GET /api/v1/projects/:id/builds` |
| `get_build` | `build_id` | `GET /api/v1/builds/:id`: counts (`against_main` is what the branch changes against main, `to_review` what still waits), and each snapshot's group, diff numbers, regions, review state, `carried_from` and `approved_earlier`; and, when a second platform is in play, `twins`: each shot's twins on the other platforms and the shots with none ([Twins](#twins-across-platforms)); each is marked `stale` with its `stale_cause` ([Stale twins](#stale-twins)) |
| `get_parity` | `build_id`, `manifest?` | the same result as `pixelslash parity --build ID --json`: each twin pair's metrics mismatches, the pairs not measured, and stale declarations ([Parity between twins](#parity-between-twins)). Drift is in the result; the tool does not fail on it |
| `get_parity_view` | `build_id`, `name`, `theme` | `GET /api/v1/builds/:id/parity`: one key's web, android and ios columns, the metrics sentences per pair and a similarity hint per native column ([Parity view](#parity-view)). The hint is a hint, never a verdict |
| `list_stale` | `project?`, `platform?` (`android`, `ios`) | `GET /api/v1/projects/:id/stale`: the stale twins, each with its sentence and cause ([Stale twins](#stale-twins)) |
| `get_snapshot` | `snapshot_id` | `GET /api/v1/snapshots/:id`, with image URLs but no pixels; a snapshot with [layout metrics](metrics.md) also carries them as `metrics` (the file's JSON, fetched from `metrics_url`) |
| `get_snapshot_images` | `snapshot_id`, `which?` (`head`, `baseline`, `diff`) | the snapshot's PNGs, as images |
| `list_flakes` | `project?` | `GET /api/v1/projects/:id/flakes` |
| `list_detection_flags` | `project?`, `limit?`, `cursor?` | `GET /api/v1/projects/:id/detection-flags` |

Two tools decide, each one `/api/v1` call whose text is the API's reply as sent. They do what the web app's buttons do, so the build page, the shot's reviewer and the PR's PixelSlash status then read as after the same click:

| Tool | Arguments | Writes |
| --- | --- | --- |
| `review_snapshot` | `snapshot_id`, `state` (`accepted`, `rejected`) | `POST /api/v1/snapshots/:id/review` |
| `accept_build` | `build_id` | `POST /api/v1/builds/:id/accept-all` |

`project` is an id or a name; without it, `--project`, then `upload.project`, then the only project the token sees.

- **What it writes to the server.** `review_snapshot` and `accept_build` record a review decision, and `resolve_flake` ([below](#using-pixelslash-from-your-agent)) marks a flake resolved, and only after a stable run on this machine. A decision stays a person's: it needs a personal token (a CI or org token is refused) and is recorded under that token's user, as a click in the web app is, so let the agent decide only for you, after it has looked at the images with `get_snapshot_images`. No tool uploads or manages tokens. The `dev_*` tools write only to the worktree's `.pixelslash/dev/`, and the fix-loop tools only to their `out` dirs.
- **`get_snapshot_images` hands page shots to whatever model your agent uses.** The PNGs are fetched from the configured server only when that tool is called, and go back to the agent, which sends them to its model wherever that model runs. No other read tool returns pixels; the `dev_*` tools return the local shots, diffs and refs the same way. An image URL that is not on the configured server is not fetched.
- Nothing is sent anywhere but the configured server. Stdout is the MCP channel; the server logs one line to stderr.

### Using PixelSlash from your agent

The server also runs the local fix loop: **read** what the server says changed or is flaky, **reproduce** it on this machine, **change** the code (or, for content that is meant to move, the config), **re-check**, and **resolve**. The app must already be up at the config's `baseUrl`; no tool starts a dev server beyond the config's own `start` command. Shots are taken in the worktree the server was started in and stay there. Each tool runs the same function as its CLI twin with `--json`, and its first text is that twin's JSON:

| Tool | Arguments | Twin |
| --- | --- | --- |
| `check_local` | `only?`, `base?`, `flake_retries?`, `out?` | [`pixelslash check --json`](#check-before-you-push): captures here, compares with the baselines the server would pick for this commit, and returns each shot's status and regions and the report's path. Nothing is uploaded |
| `capture_local` | `only`, `out?` | `pixelslash capture --only NAME --json`: one route or story (or the ones named), every variant; the JSON, then each PNG as an image |
| `check_flake` | `flake_id`, `runs?`, `out?` | [`pixelslash flake ID --json`](#fixing-a-flake-locally): stable or not, each run's regions, the suggested fixes and the report |
| `suggest_ignore` | `flake_id`, `runs?`, `out?` | `pixelslash flake ID --suggest --json`: the suggested config changes (an ignore area, a stabilise setting, `flaky: "skip"`) as edits, each with the exact line it sets. It writes nothing: the agent shows the edit and the user makes it |
| `resolve_flake` | `flake_id`, `runs?`, `out?`, `note?` | `pixelslash flake ID --resolve --json`: reproduces it and resolves it on the server only when every run was the same. An unstable run sends nothing and returns `resolved: false` |

`only` is a name or a list of names. The prompts teach an agent the loop:

- **`fix-flake`** (argument `flake_id?`): `list_flakes` to read it, `check_flake` to reproduce it, fix the page or `suggest_ignore` and show the user the edit, `check_flake` again until stable, then `resolve_flake` with a note on what fixed it.
- **`explain-build`** (argument `build_id?`): `get_build`, `get_snapshot` and `get_snapshot_images` to say what changed, `check_local` on the changed shots to reproduce them, fix, `check_local` again, then report what is fixed, what still differs and what the user should accept on the server.

- **Progress and cancelling.** A client that sends a progress token gets one `notifications/progress` per shot (`progress` of `total` runs). Cancelling a call stops it before its next shot; the shot already in the browser finishes, bounded by its timeout.
- **What an agent cannot do.** No tool uploads anything or writes the config. Nothing is sent anywhere but the configured server: `check_local` reads baselines and their PNGs, the flake tools read the flake list, and of these tools only `resolve_flake` writes, as `pixelslash flake --resolve` does. Accepting and rejecting are the two review tools [above](#your-coding-agent-pixelslash-mcp).

### Feature mode from your agent

The same server drives [`pixelslash dev`](#feature-mode-pixelslash-dev), so an agent can build a page toward its spec and references and look at each iteration itself. The session is the one of the worktree `pixelslash mcp` was started in. Each tool runs the same function as its `pixelslash dev … --json` twin, and its first text is that twin's JSON; shots, diffs and refs follow as images, scaled down to at most 1024 px wide.

| Tool | Arguments | Twin |
| --- | --- | --- |
| `dev_start` | `target?`, `url?`, `viewport?`, `theme?`, `against?` (`previous`, `main`), `judge?`, `ds?` | `pixelslash dev`: starts this worktree's session, or attaches to the one running, and returns `{ started, target, page, by }`. `page` is the live page, which shows every iteration the agent makes |
| `dev_run` | n/a | `dev --once --json` with a session live: one run through the session, then its iteration with each shot and diff |
| `dev_latest` | `target?` | `dev latest --json`: regions, counts, timings, file paths, the judge's `differences`, and the images, without shooting |
| `dev_pin`, `dev_unpin` | `id?` | `dev pin\|unpin --json` |
| `dev_spec` | `target?`, `viewport?`, `theme?`, `refresh_refs?` | `dev spec --json`, except that each ref's `image` names the image block that carries it (`"image 0"`) rather than holding a data URL |
| `dev_stop` | n/a | `q`: stops the session this server started. A session started in a terminal is left running, and `dev_stop` says to quit it there |

- **The loop.** The prompt `build-to-spec` (argument `target?`) walks it: read `dev_spec`, `dev_start`, edit, `dev_run` or `dev_latest`, repeat until the shot matches, then `dev_pin` and `dev_stop`. The tool descriptions tell the agent to check after every edit. A save re-runs the session as it does in a terminal, so `dev_latest` after a save shows that run.
- **The session lives as long as the server.** One the server started stops when the agent's client closes it; one started in a terminal is driven through its live page, as a second `pixelslash dev` would be. One session per worktree still holds: `dev_start` on a different target than the live session's is an error.
- **What an agent can change.** It can run and pin, and pins are local to the worktree. The `dev_*` tools accept, reject and upload nothing, and no tool writes a config. `--against main` reads main's baselines with the server's credentials, read-only; the server flags (`--config`, `--server`, `--token-path`, `--project`, `--base`, `--figma-token-path`) are the session's.
- The judge's `differences` are descriptions, never a pass or a score, as on the live page.

## Uploading to a server

Nothing leaves the machine unless you ask: `pixelslash upload` and `pixelslash capture --upload` are the only commands that send page shots to a PixelSlash server, and they send them only to the server you name. The judge never sends one anywhere: its images go to the local model on this machine. The same CLI talks to the hosted app and to a self-hosted one.

```bash
pixelslash upload DIR [--server URL] [--token-path PATH] [--project ID|NAME] [--subproject NAME] [--base BRANCH] [--branch NAME] [--pr N] [--brief FILE | --brief-text TEXT] [--config FILE] [--flake-retries N] [--concurrency N] [--judge] [--wait [--timeout DURATION] [--interval DURATION]]
pixelslash upload --bundle DIR [--server URL] [--token-path PATH] [--project ID|NAME] [--subproject NAME] [--base BRANCH] [--branch NAME] [--pr N] [--brief FILE | --brief-text TEXT] [--config FILE] [--wait [--timeout DURATION] [--interval DURATION]]
pixelslash upload --skipped [--server URL] [--token-path PATH] [--project ID|NAME] [--subproject NAME] [--base BRANCH] [--branch NAME] [--pr N] [--config FILE]
pixelslash upload --reuse COMMIT [--server URL] [--token-path PATH] [--project ID|NAME] [--subproject NAME] [--base BRANCH] [--branch NAME] [--pr N] [--config FILE]
pixelslash capture [--config FILE] [--out DIR] [--concurrency N] --upload [--server URL] [--token-path PATH] [--project ID|NAME] [--subproject NAME] [--base BRANCH] [--branch NAME] [--pr N] [--flake-retries N] [--judge]
```

- `DIR` is a shot dir: a `manifest.json` and the PNGs it names (what `capture` writes). An entry's [layout metrics file](metrics.md), when it has one, is sent with its PNG. The whole manifest and every PNG are checked before anything is sent, so a bad dir never opens a build on the server.
- The token is a per-project CI token (`psci_…`, issued in the project's settings). An org token (`psorg_…`, issued under Organizations → Tokens) reaches every project of its org; like a personal token it names the project, but it never defaults to "the only one": with neither `--project` nor `upload.project` it is exit 2, naming both. A personal token (`psu_…`, issued under Settings → API tokens, with an optional 30-day, 90-day or 1-year expiry) acts as its user and reaches every project of that user's orgs; with one, `upload` names the project it opens the build in, resolved as in [Signing in](#signing-in-and-reading-builds) (`--project`, `upload.project`, or the only one the token sees). It comes from the file `--token-path` names, else `PIXELSLASH_TOKEN`, else the one `pixelslash login` stored for the server. Never put it in git.
- The build goes to the project's subproject `--subproject NAME`, else `upload.subproject` in the config, else to the project itself ([Subprojects](#subprojects-one-project-several-kinds-of-shot)).
- The server is `--server`, else `PIXELSLASH_SERVER`, else `upload.server` in the config (`"upload": { "server": "https://…", "baseBranch": "main", "project": "web", "subproject": "e2e" }`; `upload` finds a config without `--config` only if one sits in the working dir, and runs fine without one).
- From the local git checkout it sends the commit, the branch, the **merge-base** with the base branch (`--base`, else `upload.baseBranch`, else `main`; `origin/<base>` is tried first) and up to **200 ancestor SHAs of the merge-base** (its first-parent history, nearest first; `git rev-list --first-parent`), so a project that nx or turbo "affected" skipped for many commits on main still finds its last build there. Without the base branch in the checkout (a shallow clone) it warns and sends no merge-base, and only HEAD's 20 nearest parents: check out full history in CI (`fetch-depth: 0`). The branch is `--branch`, else `GITHUB_HEAD_REF` / `GITHUB_REF_NAME`, else the checked-out branch; a detached `HEAD` with none of those is a usage error. The PR number is `--pr`, else read from `GITHUB_REF` (`refs/pull/N/…`). In GitHub Actions it also sends the id of the run the push started, which the server uses to tell a pull request's newer head from an older one: `GITHUB_RUN_ID` in a `pull_request`, `pull_request_target` or `push` run, and in a `workflow_run` run the id of the run it follows (`workflow_run.id` in the event payload at `GITHUB_EVENT_PATH`) when one of those three triggers started that run. Other triggers, such as `workflow_dispatch` or `schedule`, send none, and the server orders that build by arrival.
- `--brief FILE` or `--brief-text "…"`: Your own words on what the build means to change, sent with the build (a PR body, a ticket's acceptance). Giving both is exit 2. It is trimmed and at most 4000 characters: a longer one, or a missing file, is exit 2 before anything is sent. The CLI reads it from the file or the flag only; nothing fetches a PR body, a commit message or a ticket. It is stored on the build (`builds.brief`), never in the manifest or the local report, and capture, `check` and `compare` do not read it. The build and branch pages show it as plain text, labelled as the uploader's words, and the build's AI summary reads it (below). It decides nothing: status, counts, exit codes and the review are the pixels' alone. `capture --upload` sends none.
- While it runs, an upload prints one line on stderr every 15 s, moved or not: `progress: measured 120/756, changed 98, re-captured 190, sent 110/756, 45s`. Before the build is open the line is `progress: opening the build, 15s`, and once every shot is sent `progress: finalizing, 61s`. `changed` is left out when the CLI does not diff the shots itself. An upload under 15 s prints none, and `upload --bundle` has no such lines. stdout does not change.
- It opens a build, uploads each PNG, then finalises with the shot count and the run's [timings](#step-timings); the server diffs inside that request. Exit 0 on success. Exit 1 when the server refuses (wrong or revoked token, 4xx/5xx) or cannot be reached, and the last two stderr lines are then `nothing was uploaded` or `upload incomplete: <n>/<m> shots sent`, and `UPLOAD FAILED: <reason>`; the build is then left open on the server, unfinalised, and its shots are not counted. The message names the step (`open build`, `upload <snapshot>`, `finalize`) and the server's answer in one line. A request the API never answered (the connection failed, a 502/503/504, or a 5xx that is not the API's `{"error"}` JSON, such as `vite preview`'s proxy page) is tried again after 1, 2, 4, 8 and 15 s (30 s in all, six tries: a server restart is about 13 s), with a warning on stderr for each retry; an error the API itself answered is not retried. Every step is safe to repeat, and a repeated open at worst leaves an empty unfinalised build behind. The server measures the build inside the finalise request, and the CLI waits up to 2 minutes for that request's answer. Past that it gives up on the request (the warning says `no answer within 120 s`) and finalises again, which does not start a second run (no finalise, nor a retry of one, starts after the 10 minutes below, so a server that stops answering ends the upload within 12): while the server is still measuring, the answer is `processing`, and the CLI asks again after 2, 5 and 10 s, then every 15 s (a warning on stderr for each), until the answer is the build's outcome. The 2 minutes is well inside the 5 minutes the server holds a run's claim, so a run that is still going is waited on, never mistaken for one that died. A build still `processing` after 10 minutes of finalising is exit 1 (`build <id> was still being measured on the server after 10 minutes`); a `ci` build whose run died meanwhile is answered `errored` (`the run measuring this build died; re-run the CI job`) once its claim is 5 minutes old, and is exit 1 the same way. So is one whose answer is `errored` (`UPLOAD FAILED: build <id> errored on the server: <reason> (<build page>)`), after the CLI has finalised again while the server still had shots to measure (it gives up after three finalises in a row that measured nothing, or after 10 minutes of finalising). Exit 2 on a bad flag, a missing token or server, or a bad manifest. Re-running makes a new build.
- **It sends nothing more for a shot that is its baseline over again.** Each PNG is hashed (sha256 of its bytes), and when the open reply says `settlesUnchanged`, the first request after it is `POST /api/v1/builds/:id/snapshots/batch` with `onlyUnchanged`: every shot by hash but one with a metrics file, at most 1000 a request. The server stores the shots that are their baselines over again and names them, and they are finished: the CLI asks for no baseline, measures nothing and sends no PNG for them. A shot goes on as below when its bytes are its baseline's but it needs a record of its own: it has a change note, its ignore areas, diff options, tags, accessibility scan, composition findings, flaky policy or environment are not the baseline's, its key is marked flaky, its baseline holds a change nobody has decided, has layout metrics, has no recorded size or was measured by the server before the project moved to `ci`, its baseline is not also the default branch's (on another branch), or it is an Android or iOS shot. So does a shot with a metrics file, every shot sent to a server whose open reply does not say `settlesUnchanged`, and every shot of a bundle build.
- **Of the other shots it sends only the PNGs the server does not already hold.** Their hashes are sent to `POST /api/v1/builds/:id/known`, at most 1000 a call; the server names the ones it already holds, and those shots are registered by hash with no `file` part. Every other part of the shot (its meta, metrics, CI results and masks, accessibility scan, tags, judge sentence) is sent and stored as for any shot, so the build reads the same as one sent with every PNG: rows, counts, verdict and exit code do not change. Uploading the same directory twice sends no PNG the second time. The server matches only a PNG held by a finished build (not one still `uploading`) of **the same project**: another project's or another org's hash is never named, and a PNG it names but no longer finds when the shot arrives (a 409, code `image_unknown`) is sent again with its file. A server from before this endpoint answers `/known` with a 404 and the CLI sends every PNG, as it always did; any other failure of `/known` sends every PNG too, with one warning. A PNG sent with its file is hashed by the server from the bytes it received, never from a hash the client claims. The hashing reads each PNG once more and sends nothing. A held shot with no layout metrics, no flake record and no CI results is registered in a batch (`POST /api/v1/builds/:id/snapshots/batch`, at most 1000 shots a request) instead of one `PUT` each; a hash the batch names as `missing` is sent by `PUT` with its file, and a server from before the endpoint (a 404) gets a `PUT` by hash per shot. Every other shot goes by `PUT` as before.
- `--skipped`: Record that this commit captured nothing on purpose (a task cache skipped every capture). It takes no `DIR`. It records a passed build with no shots that changes no baseline, so the commit still gets its PixelSlash status, unless the project (or `--subproject`) already built this commit: that build is kept and nothing is recorded. See "Nothing ran at all" under [Subprojects](#subprojects-one-project-several-kinds-of-shot).
- `--reuse COMMIT`: Make the default branch's build of `HEAD` from the passed build of `COMMIT`, a commit with exactly the same files. It is for the run after a merge: a pull request's head that passed has the merged commit's files, so its shots become the baselines and none is captured or sent. It takes no `DIR`. `COMMIT` must be in the checkout (fetch the pull request's head first). Exit 1 when the two commits' files differ, or when the server has no build at `COMMIT` in the same project or subproject, or that build has not passed, holds no shots, or holds native shots (iOS, Android): capture and upload then, as for any commit.
- A finalised upload records its build in `DIR/build.json` (`{ "server", "build", "commit" }`), so `pixelslash status` in the same working dir, at the same commit, reads that build; a record from another commit is ignored. `upload --wait` is `upload` then `status --wait` on that build, and exits as `status` does (see [Block CI on review](#block-ci-on-review)); a failed upload exits as before, without waiting.
- `--bundle DIR`: Send a static Storybook build for the server to render. `DIR` is the static build `build-storybook` wrote (its `index.json` and `iframe.html`). Nothing is captured on this machine: the CLI packs the directory as a gzipped tar, with `index.json` first, and sends it with the config's `storybook` block, viewports, themes and diff options (the render plan). The server's renderer, a headless Chromium on the server's own host, opens every story the plan names, as many at once as the renderer has CPUs (the config's `concurrency` can ask for fewer, not more), waits for each to settle as a client capture does, and uploads the shots to the same build, which is then measured, stored and reviewed like any other. The config must have a `storybook` block and no `setup`, `routes`, `composition` or `features`: anything else is exit 2 before anything is sent. A server with no renderer (`RENDER_URL` unset), or a project that diffs in `ci`, refuses the build with a 409 (exit 1), and the client capture works as before. The bundle is at most 64 MiB compressed; it is deleted when the renderer finalises the build or reports that its render failed. A render that fails ends the build `errored` with `render failed: <reason>`. `--wait` waits for the render and the review, as `status --wait` does; without it the CLI exits 0 once the server has taken the bundle.

What the server stores per shot: `name`, `platform`, `browser`, `viewport` (`WxH`), `theme`, `tags`, the resolved diff options (`diff`, stored as JSON in `snapshots.diff_options`; a client that sends none stores `{}`), the ignore boxes (`ignore`, JSON in `snapshots.ignore`, image px; a client that sends none stores `[]`), the environment fingerprint, the judge's sentence when `--judge` wrote one (`changeNote`, in `snapshots.change_note`; see below), a composition-only project's findings (`composition`, JSON in `snapshots.composition`; a malformed one or more than 500 findings is a 400; see "Composition-only projects"), the accessibility scan when the config asked for one (`a11y`, JSON in `snapshots.a11y`; null is not scanned; a malformed one or more than 200 violations is a 400; see "Accessibility checks"), and the PNG under the org's prefix in the blob store (R2 on Cloudflare), once per org: it is keyed by its sha256, so a shot whose bytes the org already holds (in any of its projects) points at that blob and stores nothing. The manifest's `path` and the variant's `name` are not uploaded: a shot is identified by name + platform + browser + viewport + theme, so two manifest entries that differ only by variant name are refused. A web entry carries no platform; `upload` sends `linux`, which is what the pinned capture image is. A native entry (`import --platform android|ios`, PS-293) sends `android` or `ios`, and its device label in `browser`: the key and its unique constraint are the same, and the device is matched exactly like a browser name. The label is 1 to 80 letters, digits, spaces or `_.()+,:/-` (a web browser stays a single word); anything else is a 400. The fingerprint then also carries `platform`, `device` and `scale` (a string), so a changed device, emulator image or scale is a re-baseline, not a wall of diffs. A web fingerprint is exactly three fields as before.

The endpoints `upload` calls (`POST /api/v1/builds`, `POST /api/v1/builds/:id/baselines`, `POST /api/v1/builds/:id/known`, `POST /api/v1/builds/:id/snapshots/batch`, `PUT /api/v1/builds/:id/snapshots`, `POST /api/v1/builds/:id/finalize`, and with `--bundle`, `PUT /api/v1/builds/:id/bundle`), with their bodies and replies, are in [API](#api).

### Where the diff runs: ci or server

**Where the diff runs (`ci` or `server`).** Each project has a diff location, set on its settings page:

- **`ci`**: the CLI measures each shot in the CI job, with the same engine the server has, and the server only checks and stores what it sent.
- **`server`**: the server measures every shot when the build is finalised (below).

A new project on the hosted app is `ci`. A new project on a self-hosted server is `server`, unless its `DEFAULT_DIFF_LOCATION` var says `ci`. Projects from before the setting existed are `server`.

Changing the setting applies to the next build. The settings page warns about this: a build measured on one side is not guaranteed to match one measured on the other (the engine version can differ). A build that is open while its project is switched errors at finalise. Run it again.

The CLI does not pick baselines. `upload` and `capture --upload` ask the server for the baseline of every shot that the first request did not settle (`POST /api/v1/builds/:id/baselines`): the same pick that finalise makes, with the rules below. The reply says where the project diffs.

- **A `server` project:** the CLI uploads the PNGs as before, and the server diffs them. There is no flag to choose the other side: the project decides. The server stores each upload's sha256 and size; a shot whose hash equals its baseline's is stored `unchanged` with no `diff.png` and without reading either image, and a shot or baseline with no stored hash (one uploaded before ob 1948) falls back to comparing the two files' bytes, which still skips the overlay. The shot page says "identical to baseline: same bytes, not diffed". The CLI also diffs there, only to decide whether to re-capture and what the judge describes; it skips fetching a baseline whose `sha256` (on the pick) equals the hash of the shot's own PNG, since identical bytes are unchanged, and a pick with a `null` or no `sha256` is fetched and diffed as before.
- **A `ci` project:** the CLI fetches each baseline image and diffs the shot against it, using the shot's own diff options and the ignore boxes of both shots. It sends `diff_result`, the status, the diff mask PNG and its engine version with the shot. It skips one case, when the reply says `settles_same_bytes`: every shot the pick names (`baseline`, `accepted`, `main` and `main_behind_area`) has the `sha256` of the shot's own PNG and a known `size`. The CLI then fetches, diffs and sends nothing for it, so an unchanged shot can go in the batch, and finalise stores it `unchanged` by its hash, with no mask and `measured_by: server`. When a baseline carries an open change and the shot differs from it, the CLI also measures the shot against the accepted shot, so the server has whichever result its pick needs. When a result is a **masked match** (`unchanged` only through an ignore area the shot does not declare itself; see [Baseline rules](#baseline-rules-what-a-shot-is-compared-against)), the CLI measures the shot against main's shot too, which the baselines reply names in `main` when it is not the baseline (with `main_behind_area` when a parent branch's area decides it, and `main_moved` when a rebase moved the branch onto it). That result is how the server knows whether the shot differs from main: it counts no change, asks for no re-capture and gets no judge's note. At most three results per shot.

Finalise in a `ci` project runs no diff. Each result is checked for shape and bounds against the shot's PNG header, without decoding a PNG, and its status must follow from its counts under the shot's thresholds. A shot whose result fails these checks is not measured on the server instead. Its `diff_error` names the reason, and the build ends `errored` with how many shots failed and the first three by name. The failures are:

- no result, for a shot whose bytes are not its baseline's. This is also how a stale baseline (below) reads for a shot the CLI sent without a result. Re-run the CI job;
- a result that is not a result;
- no result against main's shot for a masked match that needs one (`no result against main's shot <id>, which this shot needs because it matched its baseline only through an ignore area it does not declare; re-run the CI job with the latest CLI`), which is what a CLI from before this rule sends. None is needed on the default branch, when main holds no shot of the key, when main's shot is from another environment, or when it is the shot's own baseline;
- a **stale baseline**: the result was measured against a different shot than finalise picked, for example because a reviewer accepted or rejected a candidate shot during the upload.

In a `ci` project both picks, the CLI's and finalise's, count only builds that had their verdict when this build was opened. A main build that is still diffing when a pull request's build opens is not its baseline, even when it finishes before the pull request's upload does: the pick falls to the nearest older build, and the next build after it picks it up. A `server` project picks at finalise from every build decided by then.

Carries and the default branch's auto-accept work as on the server. A CLI from before this setting sends no results, so a `ci` project refuses it when the build is opened: `426 this project diffs in CI; upgrade the CLI`. A CLI talking to a server from before the setting skips the baselines request and uploads as before. Every shot records who measured it (`measured_by`: `ci` or `server`) and the engine version, and the shot page shows both.

### Thresholds set in the review app

This applies to **server** projects. A member of the project's org can set `threshold`, `minChangedPixels` and `minChangedRatio` from a shot's page, for the test (every variant of that shot name) or for the test in that one variant. The precedence is, key by key: UI variant > UI test > config (variant > route > project) > engine default. Saving re-diffs the open build's matching shots at once and updates the build status; every later build is measured with it. An empty field is unset, and clearing an override falls back to the config. The shot page shows each value's source (`set in the UI by @login on <date> (this test, this variant); config says 0.01`). Every change writes an audit row (who, when, before and after), shown on the project's settings page and, for its tests, on the build page. To keep nothing only in the UI, each override offers its config snippet, and the settings page exports them all as a `pixelslash.config.json` fragment: merge each route's `diff` and `variants` into the route of that name, and the `variants` it names into yours (it names a variant by the config's default name, `chromium-1280x720-light`). Uploaded instead of the overrides, the export gives the same verdicts, unless the config already sets the same key on that variant, which beats a route's value. A `ci` project refuses an override: its diff is the CLI's, measured with the config alone.

### Ignore boxes drawn in the review app

This applies to **server** projects. On a shot's page, `Draw ignore box`, drag over the shot, then ignore that area for the test (every variant of that shot name) or for the test in that one variant. The box is in image px, as the diff measures. It is added to the shot's uploaded `ignore` areas (the union, never a replacement), saving re-diffs the open build's matching shots at once and updates the build status, and every later build is measured with it. The shot shows every ignored area hatched and labelled with its source: `UI` for a drawn box, `config` for an uploaded area, `manifest` for one uploaded with a PNG import. When a changed region touches an ignored area's edge the page warns that content may have moved out of the ignored area. Each box records who drew it and when; the project's settings list the active boxes, clear one (the box stays in the trail with who cleared it) and include them in the overrides export, under `ignore` on the route or on its variant. Each box also offers its config snippet. The export is in image px while the config's rectangles are in CSS px: divide by the device scale factor when it is not 1. A `ci` project refuses a box. Redact masks are untouched: an ignore box only stops the diff counting the pixels, which stay in the stored PNG.

### A sentence on what changed: the judge on upload

With `--judge`, the local vision model (the same `mlx_vlm.generate` or `ollama` as the DS judge) writes one plain sentence per changed shot, such as "The Save button moved below the form". It is shown the baseline's PNG, the branch's PNG and the boxes the diff measured, and is told to say only what changed, with no verdict and no score.

- To know which shots changed, the CLI diffs each shot against the baseline the server picked, in a `server` project too, as for flaky shots. A `server` project is still never sent that diff.
- The sentence goes up as `meta.changeNote` (one line, at most 300 characters; the server collapses whitespace, drops a trailing full stop, cuts it to 300 and drops anything that is not a string, never a 400). It is stored in `snapshots.change_note` and shown on the build page's card, labelled as the judge's, and in the branch page's change summary. An unchanged or new shot gets none.
- The images go to the local model, which runs on this machine. No other model sees them.
- The sentence decides nothing: not a review state, a threshold, a build's verdict or an exit code.
- With no local judge, the run prints `skip: no judge` and uploads without sentences. A model that fails on a shot is a warning on stderr (`judge: <shot>: <why>`), and that shot uploads without one.
- `--judge` on `capture` needs `--upload`.

### AI explanations on the server

A project can name an OpenAI-compatible vision endpoint in its settings (**AI explanations**): a base URL, a model and an API key. An org can name one too, once, on the **AI model** tab of its settings (`/orgs`), with the same form and rules, so each project does not repeat the key. A project's own settings win; a project without any uses its org's; with neither, there is no model. The project's settings page says which applies ("Using the org's model (<model>)", "This project's model", or none), and **Use the org's model instead** clears the project's own back to the org's. An owner of the org can set or clear the org's model. DeepSeek is the documented example (`https://api.deepseek.com`, `deepseek-flash`), and any endpoint that answers `POST {base URL}/chat/completions` with image parts works.

- After a branch build gets its verdict, each `change` region of each changed, undecided shot is sent to that model as three crops: the baseline, the new shot and the diff overlay, cut to the region's box plus 16 px on each side. Nothing else of the shot is sent: one call per region, at most 8 per shot, a shot's regions asked at once. Explaining runs off the finalise request, on a queue (`EXPLAIN`, queue `pixelslash-explain`; miniflare runs it on a self-host), one job per shot, so each call has the whole model timeout however much of the diff budget the run used (ob 1875). While a shot waits, the build and shot pages say `explaining…` and reload themselves. A job whose model fails is tried 3 times, then the shot keeps the failure (for example `the model answered 401`) and is reviewed as plain pixels; one still queued after 15 minutes reads `explaining stopped`. A failed call is logged once per shot (never with the key), so a wrong key or base URL can be found.
- The model answers with a label (`intended`, `unintended` or `noise`) and one sentence. Both are stored on the shot (`snapshots.ai_review`), shown in the shot page's side panel and on the region's box, and counted on the build page's card.
- **Noise is only labelled unless the project opts in.** With **Auto-pass noise** on, a shot whose every changed region the model labels `noise` is accepted with no reviewer; the build page lists it under **AI-filtered**, and a person can still open it and reject it. A shot with a region left unexplained is never auto-passed, and neither is a shot whose size changed: its regions cover only the overlap.
- With no model set, nothing is sent anywhere. A call that fails or answers in the wrong shape stores nothing for that region. A shot with no region explained shows `skip: no judge`, and the failure when there was one, and is reviewed as plain pixels; the build's verdict never waits on the model.
- **A summary of the build.** Once every shot is explained or has failed, the same model is asked once, text only, for a short summary of the whole build, shown at the top of the build page. It is given each changed, new and removed shot's name and variants, the changed px and region count, and the stored region explanations; never an image. It groups a change seen in several variants into one sentence and names the new and removed shots, and each sentence links to the shots it describes. The page states the unchanged and not-measured counts and the regions labelled likely noise itself, so a shot that was not compared is never called unchanged. The summary is stored on the build (`builds.ai_summary`) with the model and the time, is written again when a resumed or re-run diff finishes, and **Regenerate** asks again. With no model, or a failed or malformed answer, nothing is stored and the page says `skip: no judge`; a failed Regenerate keeps the summary already stored, since nothing was measured again. Like the explanations, the default branch's builds are not summarised. It changes no verdict, no review and no exit code.
- **The summary against the brief.** When the build carries a [brief](#uploading-to-a-server), the same one call gets it too, quoted line by line after the shots as untrusted data, and is asked for one more line: whether the changes match the brief, naming anything that changed which it does not explain and anything it describes that did not change. A brief over 4000 characters (only possible past the API, which refuses it) is cut to its first 4000 and the prompt says so. The page shows that sentence after the others, marked `Against the brief:`, and the model line says `read against the brief`. It is the model's read, not a check: nothing reads it. A build with a brief where nothing changed asks no model and says nothing changed, not that it matches. The brief goes to this call only; region explanations and the DS judge never see it. Without a brief the prompt and the summary are what they were before it.
- The key is stored for the project (or the org) on the server, sealed under `MODEL_KEY_SECRET`, and never shown again; the page shows only that one is set. Changing the base URL needs the key again, so a saved key is never sent to a new host. A model's error reply is never shown or logged with the key in it.
- A re-run whose result is the same keeps the explanation; one whose result moved is explained again. The default branch's builds are accepted on finalise and are not sent.

### When the server cannot measure a shot

**The server diff has a ceiling.** It runs inline in the finalise request, on a Worker with a 30 s CPU limit and a 128 MB isolate (decided 2026-10-20; no Queue for beta). Measured at 1280×4000: a typical shot takes about 0.8 s, a shot where every pixel differs about 15 s. One whole-page change fits; several do not. When the diff stops itself before the limit, the build ends `errored` and `error` names the limit (`diff ceiling: measured N of M shots…`); no shot is downscaled or cropped to fit. A self-host that sets `DIFF_LIMIT_MPX` also has a pixel limit: a shot over it ends the build `errored`, naming the size and the limit. The finalise reply still carries `200`, so read `status` and `error`. A build too big for one run is resumed: finalise again and the server keeps what it measured and diffs the rest under the same budget, so repeated runs reach the end. The finalise reply carries `unmeasured`, the count still to measure, and `pixelslash upload` finalises again by itself while it is above 0 (a warning on stderr for each). A slow shot can take a whole run and measure nothing, so a count that does not fall is tried again too; the CLI gives up after three finalises in a row that left the count where it was, or after 10 minutes of finalising in all, and then exits 1 with the `errored` build's reason. A hard kill by the runtime (one shot alone passing 30 s, or the isolate limit) cannot be caught in the request and can leave the build at `processing`; recovering a build stuck that way is a separate ticket. A `ci` project's finalise reads no PNG, but its run keeps the same budget, so no finalise request runs long enough for the CLI to give up on it: a build of many shots stops at the ceiling with the results it checked kept, and the next finalise checks the rest, as above. That is the one errored `ci` build measured again; any other is not: finalising it again is a 409, and the build page says to re-run the CI job.

**One shot's diff failing does not stop the others.** A shot whose server diff throws (its baseline missing from storage, a PNG that does not decode) keeps the reason in its `diffError` and is left unmeasured; the rest are measured, and the build ends `errored` naming each failed shot (`N of M shots could not be measured…`). The build page of an errored server-diff build has **Re-run errored shots** (the same as sending finalise again: only the shots with no result are measured), and on a build with a verdict each shot's page has **Re-run this shot**, which measures that one shot again. Both work from the PNGs the server holds (nothing is captured), and the build gets its verdict once none is left unmeasured; a picked shot whose re-diff fails errors the build and loses its review. A re-run shot whose result is the same keeps its review; one whose result moved goes back to pending (and is accepted again on the default branch, unless it is flaky). On every branch but the default one a rejected shot follows one rule instead: the rejection outlives every re-diff until the shot is measured to match main ([baseline rules](#baseline-rules-what-a-shot-is-compared-against)). An ignore box that would make the shot match main, but whose re-diff errors, does not lift the rejection, and neither does **Re-run errored shots** after it, even when the shot then matches main: the next upload does. A removed shot whose removal was rejected stays rejected through **Re-run errored shots** too. A decision sent while a re-run holds the build is refused and changes no shot. A `ci` project has neither control, and the server refuses the re-run (ob 1738).

**A build never claims a verdict on a shot it did not measure** (PS-282). A shot whose fingerprint differs from its baseline's is not compared (`rebaseline_needed`, counted as `rebaseline`). On the default branch it is accepted and becomes the new baseline. On any other branch the build ends `errored`, so `pixelslash upload` exits 1, and the reason (on stderr and on the build's page) is `N of M shots were captured in another environment than their baselines, so they were not compared. This build: <env>. Its baseline: <env>. Upload from CI or the pinned capture image, …`, each `<env>` the fingerprint in full (`image …, browser …, fonts …`). To move the project instead: upload the default branch from the new environment, then rebase the branch onto that commit and upload it again (main's shots count only at the merge-base or its ancestors), and each such shot is measured against main's new baseline (an open change from the old environment is not carried across). A `ci` project moves the same way: the CLI sends each shot's fingerprint to `POST /builds/:id/baselines`, which names main's shot when the branch's own is from another environment and main's matches. A shot left with no result at all errors the build too (`N of M shots have no result`). A build with no result on a shot is never the next build's baseline, so the branch's open changes are still carried past it.

### Sending a shot again and finalising

Sending a shot again (same name, platform, browser, viewport, theme) replaces it. Finalising checks the server holds exactly N shots (409 otherwise) and closes the build: after that every write is a 409, and finalising again with the same N is a harmless retry. A CI token only reaches its own project's builds, an org token the projects of its org, a personal token the projects of its user's orgs; any other project or build id is a 404. 401 is a missing, wrong, expired or revoked token.

### Flaky shots

[Flaky shots](concepts/flaky-shots.md) is the guide; this section is the reference for detection on upload.

A shot is **flaky** when it differs from itself: the same page, captured again, gives different pixels. `upload` finds these before they reach a reviewer, by capturing every changed shot again:

```sh
pixelslash capture --upload --flake-retries 3
```

Before it uploads, the CLI diffs each shot against the baseline the server picked, in a `server` project too. That local diff decides only which shots to capture again, and a `server` project is never sent it. Each shot that differs is captured again `--flake-retries` more times (else `flake.retries` in the config, else 2; 0 captures each shot once). The new captures use the same route, variant and stabilisation as the first, in one browser, up to `--concurrency` (else the config's `concurrency`) at a time. `upload DIR` captures nothing new, so there `--concurrency` bounds only these re-captures and has no effect with `--flake-retries 0`. An unchanged shot is never captured again.

- A shot is **flaky** when any later capture differs from the first under the shot's own diff options and ignore boxes. Flaky means the captures disagreed with each other. It says nothing about whether the change is wanted.
- When every capture agrees, the shot is a real change, and nothing else happens.
- A flaky shot uploads its first capture, as before. The later captures go with it as evidence (form parts `flake:<run>`, runs numbered from 2). `meta.flake` is `{ runs, differed, regions, engineVersion, policy }`: the number of captures, the runs that differed from run 1, the changed regions of each differing run, and the engine version. Every shot sends its resolved policy as `meta.flaky`; a shot that is not flaky sends no `flake` and no `flake:<run>` parts.
- The server stores the detection (ob 1724). Each project keeps one **flaky shot** per shot key (name, platform, browser, viewport, theme), open or resolved, with the evidence of each build that detected it: the runs, the runs that differed, their regions and the re-captures. A second detection appends its evidence; a detection on a resolved flaky shot reopens it. A reviewer can also mark a shot flaky by hand on the shot page (with an optional note): that opens the key's flaky shot with no evidence. A malformed `meta.flake` or `meta.flaky` is dropped, never a 400, and a `flake:<run>` part that is missing, too big or not a PNG is left out of the evidence.
- A shot is **labelled flaky** when its upload carried a flake record, when its key has an open flaky shot as it is uploaded, or when it was marked by hand. Resolving a flaky shot leaves the shots already labelled as they were, as history.
- What a labelled shot does to its build is its own `meta.flaky` (else the record's `policy`, else `review`). The server keeps no policy of its own; change it in the config and it applies from the next build.
  - `review`: the shot is badged flaky and is reviewed like any change. It waits for a decision and blocks the build until someone decides.
  - `skip`: a change on the shot is "skipped: flaky". It does not count toward "to review" and does not block the build. It is not accepted either: it never becomes a baseline, so the next build is still measured against the old one. The build summary counts these shots on their own line. A reviewer may still accept or reject it by hand.
  - A labelled shot is not auto-accepted with the rest of a default-branch build, so there a `review` flaky change waits for a decision too, until its image is settled: a later build of the default branch renders the same image (it is unchanged against the one still waiting), or the build holds the same image, under the same key, as a shot a person accepted on another branch. Then that shot is accepted and becomes the baseline. The earlier build that first showed the change still waits. A `skip` shot is never accepted this way.
- The build page, each card and the shot page badge a flaky shot and link to it in the project's **Flakes** list (open flaky shots first, with their evidence; resolve with a note, or reopen). The shot page shows the runs side by side, how many differed, the policy in effect, and the exact config line that sets the other policy (a route's `"flaky": "skip"` or a story's `pixelslash-flaky-skip` tag), to copy.
- `capture --upload` re-captures in the browser it already has open. `upload DIR` re-captures through the config it finds (`--config`, or a `pixelslash.config.*` in the working dir). Without a config it warns and does not re-capture.
- A shot captured with a different image, browser or font set than this machine's is not captured again, since its runs would differ for that alone. `upload DIR` checks the image and font set before it opens a browser. The same goes for a route that is no longer in the config. Either case is a warning, and the shot uploads as captured.
- Each flaky shot prints `flaky: <name> (WxH theme): N of M runs differed; policy P`. The run writes `report.html` into the shot dir, plus the later captures under `@flake/` (`@` is outside the name alphabet, so no route's dir collides with it). The report shows each flaky shot as "flaky: N of M runs differed", with its runs side by side, the regions where they differed and its policy, then the shots that changed in every run, then the changed shots that could not be captured again and why. With nothing changed it says how many shots were measured against a baseline. It is written whenever a re-capture was possible, and is local only; each upload and each capture first removes the dir's earlier `report.html` and `@flake/`, and a report that cannot be written is a warning.
- Exit codes do not change: a flaky shot is said and sent, and whether it blocks the build is the server's decision.

### Fixing a flake locally

[Flaky shots](concepts/flaky-shots.md#find-the-cause-pixelslash-flake-id) walks through a fix; this section is every flag.

Reproduce a flaky shot on your own machine, so a fix can be seen to hold before anyone says it does:

```sh
pixelslash flakes
pixelslash flake ID --runs 5
```

`pixelslash flakes` lists the project's open flaky shots: id, name, browser, viewport, theme, how many builds detected it, and when it last moved. `--json` prints `GET /api/v1/projects/:id/flakes` as sent.

`pixelslash flake ID` reproduces one on this machine, so a fix can be tried and seen to hold before anyone says it does:

- It finds the flaky shot in the project's list and captures its key **locally** `--runs` times (default 5, 2 to 50): the config's route or story of that name, under the variant with the flaky shot's browser, viewport and theme, through the config's own capture path and stabilisation, one shot after another in one browser. `baseUrl` must already be up. No dev server is started, except the config's own `start` command, as `capture` runs it. A key the config has no route or variant for is exit 2.
- Each run is diffed against run 1 under the shot's own diff options and ignore areas. It prints each run's regions and what the engine calls them (`real change`, `sub-pixel shift`, `noise`, or `size change` when the page's size differs), then `stable: all N runs rendered the same` or `unstable: X of N-1 runs differed from run 1`. A run differs when the diff calls it changed: noise and shift regions are listed but do not on their own make a shot unstable.
- When unstable, it says what to change, most specific first: an ignore rect for each `<video>` or `<audio>` the shot holds (the element's own box, filled in; see the media note under `ignore`); a page size that moves; any stabilisation the config turned off (`animations`, `caret`, `clock`, `timers`); an ignore area around every region that changed, in CSS px, for the flaky shot's variant of the route; and last, `flaky: "skip"` on the route. For a story the ignore area and the policy are said as `data-pixelslash-ignore` and the `pixelslash-flaky-skip` tag, to add by hand.
- `--write` lists the suggestions that are config changes, each as the exact line it would set (`routes[1].variants.small.ignore += {…}`), and asks on the terminal which one to write. Only the number typed is written; an empty answer, or no terminal, writes nothing. It edits a JSON config only (rewritten as 2-space JSON, after the edited config is validated again); a JS/TS config is left alone and the change is to make by hand.
- `--suggest` lists the same config changes, each with the exact line it would set, and writes nothing. It cannot be combined with `--write` or `--resolve` (exit 2).
- `--json` prints the run as JSON instead of the text: `{ flake, measured: "local", uploaded: false, stable, differed, area, media, runs, suggestions, report, resolved }`, where each run has its `regions`, `causes`, `file` and `overlay`, and `resolved` is `null` without `--resolve`. With `--suggest` it prints `{ flake, stable, config, editable, written: false, edits, report }`, each edit with its `text`, `edit` and the `set` line (`null` for a change to make by hand). It is what the MCP tools `check_flake`, `suggest_ignore` and `resolve_flake` return. `--write --json` is exit 2: `--write` asks on the terminal.
- `--resolve` marks the flaky shot resolved on the server (`POST /api/v1/flakes/:id/resolve`, with `--note TEXT`, at most 200 characters) only when this run was stable; an unstable run prints `not resolved` and resolves nothing. Resolving needs a personal token: a CI token is refused (exit 3). `--note` without `--resolve` is exit 2.
- The runs (`runs/run<N>.png`), each differing run's overlay (`runs/diff<N>.png`) and `report.html` are written to `--out` (default `pixelslash-flake`), whose earlier `runs/` and report are removed first. Nothing is uploaded.
- Exit 0 stable, 6 unstable, 2 on a usage error, 3 when the server refuses or does not know the flaky shot, 1 when the capture fails.

### Baseline rules: what a shot is compared against

A **baseline** is the earlier shot a new shot is compared with ([Baselines and branches](concepts/baselines-and-branches.md)). A **carry** is an open change that a later build inherits unchanged until someone decides it. Upload a branch and the server picks each shot's baseline by the rules below:

```sh
pixelslash upload pixelslash-snapshots --branch my-branch --base main
```

Each shot is matched by name, platform, browser, viewport and theme, and the server picks one earlier shot for it:

1. **The branch's last build.** The same shot from the newest earlier build on the same branch whose build was not rejected, reviewed or not. A second build of an unchanged commit therefore shows 0 changed: a re-run shows only what moved since the last one. A shot accepted on build 1 and unchanged on build 2 passes on build 2. When the base's shot (rule 2's pick) is not the image that last build was measured against, because main moved and the branch was rebased onto it, rule 2 is taken instead: the branch is measured against the build at its merge-base, never an image main has since replaced. On any branch but the default one, a rejected **masked match** (defined below) passes over the branch's older shots of that key, because the older shot's ignore area would hide the rejected part again: the next build is measured against rule 2's shot on the base and shows it. A change accepted before that rejection is therefore shown once more. Shots newer than the rejected one count as usual, so once the next one is accepted it is the baseline. A pending masked match, or a rejected `changed` shot, passes over nothing. A project that diffs in CI counts a rejection given after the build was opened as not given yet.
2. **Otherwise, the accepted shot on the base.** The accepted shot from a build at the nearest of the merge-base and its ancestor SHAs (up to 200, nearest first; within one commit, the newest build). A project whose last main build is far behind the merge-base, because CI skipped it as unaffected, is fine: that build is the baseline, and a main build after the merge-base never is. A build on the project's default branch (`main` unless changed on the project's settings page) is auto-accepted, so on that branch rule 1 and rule 2 pick the same shot. A branch stacked on another branch does not build on that branch's open work: for each branch that is neither this one nor the default one, take its newest shot at the nearest of those commits, leaving out a `changed` or `new` shot nobody accepted. When it is `unchanged` against its own baseline but waits on a carried difference, or was rejected, every shot of that branch is passed over for that key, here and in the comparison with main, and the next branch's shot in order is taken. Once it is accepted, the branch's shots count again. A project that diffs in CI leaves out a decision on such an `unchanged` shot given after the build was opened, so `POST /baselines` and the finalise pick the same shot. Two cases still differ. One is a shot that was accepted and is then rejected during the upload (see "A rejected build is never a baseline" below). The other is a shot accepted during the upload whose build is not then rejected: a `changed`, `new` or plain `unchanged` shot of that branch, or a shot of the build's own branch. The finalise may pick it, and the build errors with `stale baseline`; re-run the CI job. An old build that retention deleted is never a reason to pass a shot over. A build on any other branch, `main` included when it is not the default, waits for review.

A change that is still open on the branch's last build (pending, never accepted or rejected) is not dropped by rule 1:

- A shot identical to it is stored `unchanged` with 0 changed pixels, and it **carries** that change: it still counts as "to review", its card says so and links to the build where the change was measured, and the build stays `changes` until it is decided. A third build carries from the shot that measured the change, not from the carrier.
- A shot that differs from it is measured against rule 2's accepted shot instead, and is `changed` against that. Diffing it against the unreviewed shot would let one acceptance approve a change no one has seen.
- A decision on any shot of a carried change (the one that measured it or any carrier) is the decision on all of them, in every build that is `changes` or `passed`, and each of those builds moves to its new verdict. Accepting the earliest build passes the later ones; rejecting a carrier fails every build of the change.
- **A difference from main is open until it is decided (PS-284).** A shot that is `unchanged` against the branch's last build but differs from main (`changed` or `new` against rule 2's shot) and was never accepted along the chain of builds it matches carries that difference too, from the root of the chain, so the build is `changes` and a single decision settles every build of it. A root is always on the shot's own branch: a shot whose baseline belongs to another branch's chain (main's older shot, say, after main dropped an ignore area) carries its own difference, so `carried_from` names the shot itself, later builds of the branch carry from it, and a decision on one branch never settles another's. When the root itself measured no change (such a shot, or a drift over builds that passed), the page says that the shot differs from main and whether that is decided, and links to no earlier build. This covers a previous build that ended `passed` without carrying the change (a build whose shots were never measured, before PS-282). The pixel diff is unchanged. The build page and the PR comment count and list such a shot under its status against main (Changed or New, not Unchanged; PS-285): the tabs, the summary sentence, the comment's table and the j/k walk all agree with the verdict. `GET /api/v1` keeps the measured value: its `counts` and each snapshot's `group` still say `unchanged`, and `carried_from` marks the shot. The against-main numbers are in `counts.against_main` (`{ changed, new }`, the same numbers the build page's Changed and New tabs show, carried shots included; PS-429), so a re-upload whose only differences are carried reads `changed: 0` and `against_main.changed: 1`. To summarise what a build changes against main, read `against_main`; `to_review` says what still waits for a decision. Once a difference is accepted it is no longer carried, so a later identical upload reads `against_main` 0 for it.
- **A match that needed the baseline's ignore area passes no decision on.** A comparison skips the ignore areas of both shots, so a shot can be `unchanged` only because its baseline ignored the part that differs. That is a **masked match**: the two images are not known to be the same bytes, the result is `unchanged`, and an area was skipped that the shot does not declare itself (in its upload, or as a box drawn on the test). Such a shot, when it differs from main, carries its own difference (`carried_from` is its own id): an accept given earlier on the branch does not cover it, deciding an earlier change does not decide it, and `approved_earlier` is null. **A rejection does pass on, backwards:** rejecting a masked match also rejects the undecided shots behind it on the same branch, through any further masked matches, because an older shot's ignore area would hide the rejected part from a branch stacked on it. It stops at a shot that was accepted, or that an earlier accept covers, and never reaches another branch. That accepted shot stays a baseline, but its ignore area does not pass a branch stacked on its commit. **A stacked branch is measured against the default branch when its parent's area could hide something:** when the accepted shot the branch would be measured against as main is on a branch other than the default one, declares an ignore area the new shot does not declare in its upload, and is not the same bytes, the new shot is measured against the default branch's nearest accepted shot instead, and is `new` against main when there is none. A difference then waits for a decision, once. A branch built before its parent added the area, then rebased onto the parent's accepted shot, is measured against that shot rather than its own previous one when the parent's shot is its main shot by this rule: it passes when it declares the area or has the same bytes, and is asked when it does neither. A project that diffs in CI has the same rules ([Where the diff runs](#where-the-diff-runs-ci-or-server)). Known limit: a rejection also stops after the first shot that is not a masked match, so when the branch sent the same shot, with its ignore area, at two commits before the rejected one, the older of the two stays undecided, and a branch stacked on that older commit can still pass with the rejected part. A different, later masked match of the same older shot keeps its own decision. Accepting the rejected image afterwards (a rejected build takes no decision, so upload the commit again and accept it there) accepts that shot only: the older ones stay rejected. A shot that declares the ignore area itself is not affected, so a branch that always ignores its clock is still asked once. An area counts as the shot's own when it lies inside one the shot declares, grown by 16 image pixels on every side, so a clock whose area moves or changes width a little is not asked about again; a declared area with no width or height covers nothing. Known limit: a change in that strip, up to 16 pixels wide beside an area the shot declares, can still be covered by an earlier accept. Known limit: in a project that diffs in CI, when a parent branch's masked match is accepted while a child branch's upload is running, the child can error with `stale baseline`. It never passes wrongly, and re-running the CI job clears it.
- **A new shot on a branch waits for review like a change** (it used to pass). A build whose every shot is `unchanged` against main still ends `passed`; removed shots never block. The GitHub commit status stays pending while shots wait (it fails only on a reject or an error), and its title says how many wait; the build page lists them.
- Re-running a shot of a build (the rerun path) recomputes the carry over the whole build and its verdict, so a build that ended `passed` on open changes is corrected without a new upload. Only the carry is added to shots of that build; no stored diff result, review decision or verdict of another build is rewritten. The carry reads the comparison with main, so a shot that comparison could not measure (out of budget, a different environment than main's) is not carried and still passes, unless it was already waiting on a carried change: that one keeps its carry and waits, unless its baseline is main's own shot. The same holds when its re-diff errors and **Re-run errored shots** then measures it, except that it passes once the shot it carries the change from is accepted; if retention deleted that shot, it waits. If that shot was rejected, it waits unless it is measured to match main.
- **A rejection outlives every re-diff until the shot is measured to match main.** This covers **Re-run this shot**, **Re-run errored shots**, an override and an ignore box, on every branch but the default one. To match main is to be measured `unchanged` against main's shot, or `unchanged` against a baseline that is main's shot; a comparison that was not made is never a match. Until then the shot stays rejected, with its reviewer, whether it comes out `changed`, `unchanged`, `new` or unmeasured, whether or not its result or baseline moved, and whatever was accepted earlier on the branch. An override or ignore box that makes the shot match main lifts the rejection, even when its result against its own baseline is the same; a shot still `changed` against that baseline then waits for review. A shot that already matched main when it was rejected keeps the rejection while its result is the same. **Re-run errored shots** (a finalise sent again) never lifts a rejection, even when the shot now matches main; the next upload does, and **Re-run this shot** after it keeps the rejection while the result is the same. A removed shot follows the rule too: once its removal is rejected it stays, with its reviewer, until the next upload, even when the baseline a re-run picks no longer has the shot.
- A rejected build is never a baseline, so the next build on its branch is measured against rule 2. A project that diffs in CI reads a build rejected only after the new build was opened as if those shots were still undecided, and takes no shot of it accepted since then as an accepted baseline, so the finalise picks what `POST /baselines` did. When one of them had been accepted before, the pick can still move, and the build errors with `stale baseline`; re-run the CI job.
- Known gap: a carrier whose build is still diffing when the change is decided is not moved with it. It stays "to review" until someone decides it there; that decision changes nothing on the builds already decided. An `errored` build is not affected: a resumed finalise picks its baselines again, so its carrier follows the decision (passes after an accept; after a reject it is measured again against rule 2, and one that comes out `unchanged` waits for review unless it matches main. Accepting it there leaves the rejected build failed).

### Block CI on review

`pixelslash status --wait` holds a CI job until the build is decided. It reads the build every `--interval` (default 15s) until the server has finished processing it and no shot waits for review, then exits 0 (all accepted, or nothing changed) or 4 (a shot rejected). Still waiting at `--timeout` (default 30m) is exit 5. The deadline is checked between reads, so a read the server rate-limits can end the wait about a minute late. A build that `errored` is exit 3 once a second read, an interval later, finds it still `errored` with the same error: the renderer finalises a bundle build again at once when the diff stops at its ceiling, so between two of its runs the build reads `errored` for a moment. A build whose error is different on every read is read until `--timeout`, then exits 3 with the last error it read. A build status this pixelslash does not know is exit 3 at once, naming the status on stderr, so a newer server never holds the job to its timeout. While it waits it writes the counts to stderr each time they move. A flaky shot under `"flaky": "skip"` never waits: it is listed on its own `skipped flaky:` line and does not hold the job. `--timeout` or `--interval` without `--wait` is exit 2; durations are `500ms`, `15s`, `30m` or `1h`, and a bare number is seconds.

Plain shell steps, the same on any CI. The job needs the full history for the merge-base and its ancestors (GitHub Actions: `actions/checkout` with `fetch-depth: 0`), and the project's CI token in `PIXELSLASH_TOKEN`:

```sh
export PIXELSLASH_SERVER=https://<server>
export PIXELSLASH_TOKEN="$PIXELSLASH_CI_TOKEN"   # the CI's secret store, never git

pixelslash capture --config pixelslash.config.ts     # or `pixelslash import PNG_DIR`
pixelslash upload pixelslash-snapshots --wait --timeout 30m
# exit 0 accepted or unchanged · 1 capture or upload failed · 2 usage · 3 server or build error · 4 rejected · 5 still waiting · 7 a pixelslash bug, escalate
```

To keep the upload and the wait in separate steps (a separate job, or a retry of the wait alone), run `pixelslash upload pixelslash-snapshots`, then `pixelslash status --wait` from the same working dir: it reads the build from `pixelslash-snapshots/build.json`. A job with no shot dir names the build with `--build`, `--commit "$COMMIT_SHA"` or `--branch NAME`. This calls no GitHub or GitLab API and comments on no PR; the job's own pass or fail is the signal.

### Create an organization and its first project

With a personal token, run the following commands to make yourself the owner and pass the returned id to `project create --org`.

```sh
pixelslash org create "Lab Team"
ORG_ID=$(pixelslash org create "Lab Team" --json | jq -r .id)
pixelslash project create web --org "$ORG_ID"
```

`org create` trims the name and matches case exactly among your live memberships. A single match you own prints `already exists` with the same name and id. Concurrent API requests by the same user for the same name create only one organization. Names can repeat across accounts and the dashboard still allows duplicates. If you belong to several matching organizations or don't own the match, the server refuses the request.

`--json` prints `api_version`, `id`, `name` and the boolean `created`. Both success cases exit 0. A server failure, including a refusal or an unreachable server, exits 1. A usage error exits 2.

### A monorepo: one org token

A monorepo has many projects, and one `psci_` token per project is tedious. Mint one **org token** (`psorg_…`) under Organizations → Tokens (an owner of the org can; it is shown once and can be revoked there), keep it as the CI's one secret, and name the project on each step. `project create` makes the project if the org has none of that name and otherwise says it exists, so it is safe to run on every build:

```sh
export PIXELSLASH_SERVER=https://<server>
export PIXELSLASH_TOKEN="$PIXELSLASH_ORG_TOKEN"   # the CI's secret store, never git

for pkg in web docs admin; do
  pixelslash project create "$pkg"                # created: … or already exists: …, exit 0 either way
  pixelslash capture --config "packages/$pkg/pixelslash.config.ts" --out "snapshots/$pkg"
  pixelslash upload "snapshots/$pkg" --project "$pkg"
done
```

- `project create NAME` prints the project's id and name and whether it was `created` or `already exists`; `--json` prints the server's reply (`created` is a boolean). Exit 0 both ways, 1 when the server refuses, 2 on a usage error. `project list` prints the projects the token reaches.
- An upload never creates a project. A name the org does not have is exit 2 naming it (and `project create NAME`), so a typo makes no stray project.
- An org token reaches the projects of its org and nothing else: another org's project is a 404. Per-project `psci_` tokens keep working as before.

### Subprojects: one project, several kinds of shot

A project may hold **subprojects**: a product's own shots in the project, its end-to-end shots in an `e2e` subproject, its stories in `storybook`. Each subproject has its own builds, baselines, review, thresholds, ignore boxes, flaky shots and diff location, so one kind of shot is never compared with another. Everything about the repo is the parent's: the GitHub repo and the PR comment switch, the default branch (a build on it is auto-accepted in every subproject), the AI model, and the CI tokens. A project with no subprojects works as it always did; give it subprojects only when it has more than one kind of shot to keep apart. Depth is two: a subproject has no subprojects.

```sh
pixelslash project create e2e --parent web       # an org or personal token; idempotent, as for a project
pixelslash capture --config e2e.config.ts --out snapshots/e2e
pixelslash upload snapshots/e2e --subproject e2e  # the project's own psci_ token reaches its subprojects
```

- **Tokens.** The project's CI token (`psci_…`) uploads to the project and to each of its subprojects; a subproject has no token of its own. An org or personal token names the project with `--project` and the subproject with `--subproject`, or the subproject's id as `projectId` in the API.
- **No subproject named, no subproject used.** An upload without `--subproject` (or `upload.subproject`) goes to the project itself, with its own baselines, as before. An upload never creates a subproject: an unknown name is exit 1, the server's `unknown_subproject`.
- **One PixelSlash status per project.** A pull request shows one PixelSlash status for the project and all its subprojects together, from the newest build on that commit of the project and of each subproject. It is a failure when any of them failed or errored, pending while any is still diffed or has a change waiting for review, and a success when all of them passed. Its description is the one-line total (`3 changes to review in 2 subprojects`), and its Details link opens the commit's combined review (below). A subproject whose capture a task cache skipped uploads nothing on that commit and does not hold the status; its baselines are untouched. The status may move after it first goes green, when a later subproject's upload arrives.
- **One review for the commit.** `/projects/<id>/commits/<sha>` lists every change, waiting or decided, in the project's build and each subproject's newest build on that commit, grouped by subproject with each group's totals at the top. Accept and reject there work on each build's own rows, so a decision made on the combined review shows on the build page and the reverse; `j` and `k` move across the groups, `a` and `r` decide, `?` lists the keys. A subproject with no shot on the commit shows as not run on this commit (unchanged), links its last build and counts no change. The project page links its newest commit's combined review.
- **One PR comment for the group.** The project and its subprojects share one section in the pull request's comment (below): the group's totals, a line per subproject with its state and build, and a link to the combined review. Whichever build of the group syncs, it edits that one section, in any order.
- **One PixelSlash comment per pull request.** However many of an org's projects are connected to the repo, a pull request has one PixelSlash comment, made by the first upload that names the PR and edited in place by every upload after it, never a new comment per push or per project. Each edit rebuilds the whole comment from each project's newest build on the PR's newest commit that has a verdict (a commit still uploading or diffing leaves the comment as it was): its title sums the decided builds (`39 changes to review in 2 of 16 projects`), a project with changes (to review, accepted or rejected) or an error gets a section (its summary, counts table, most changed shots and build link), a project still being diffed is named on a `Still diffing` line, and the projects with no visual changes share one `No visual changes` line. A repo with one commenting project reads as before, with no per-project heading; with several, each section is named, even when only one of them has built the commit. A project whose "Comment on pull requests" setting is off has no section, and another org connected to the same repo keeps a comment of its own. Uploads from several projects at once leave one comment: each upload reads the PR again after its edit and edits once more if a newer build has changed what it shows. Comments a PR got from separate projects before the comment was shared are left as they are: the oldest is the one edited from then on, the others stop updating.
- **Nothing ran at all.** When the cache skipped every capture, no build exists and a required status would wait forever. Run `pixelslash upload --skipped` instead: it takes no DIR, records a passed build with no shots on the project (or `--subproject`), and changes no baseline, so the commit gets its status. A commit the project (or subproject) already built keeps that build (one still `uploading`, from an upload that died, does not count): a rerun whose cache skips the capture never hides what the first run found, and the command says nothing was recorded:

```sh
if [ -d snapshots/e2e ]; then
  pixelslash upload snapshots/e2e --subproject e2e
else
  pixelslash upload --skipped --subproject e2e     # the capture task was cached
fi
```

### Check before you push

`pixelslash check` measures this checkout against the baselines the server would pick for it, and uploads nothing. It is `capture`, then the server's pick, then `compare`, all on this machine:

```bash
pixelslash check [--config FILE] [--out DIR] [--base BRANCH] [--only NAME]... [--server URL] [--token-path PATH] [--project ID|NAME] [--flake-retries N] [--concurrency N] [--json]
```

- It captures the config's routes into `DIR/branch` (default `DIR` is `pixelslash-check`). The app must already be up: `check` starts no dev server, and a down `baseUrl` fails. `--only NAME` (repeatable) captures just those routes; an unknown name is exit 2.
- It asks `POST /api/v1/baselines` for each shot's pick, with the commit, branch and local merge-base (`--base`, else `upload.baseBranch`, else `main`). That endpoint creates nothing. The CLI does not pick baselines; it downloads the ones the server names into `DIR/main` and settles a carried change the way finalise does.
- It diffs `DIR/main` against `DIR/branch` with `compare`'s code and writes the same `DIR/report/index.html` and per-shot reports, headed as a local preview. A shot the baseline build holds and this capture lacks is **removed** (only among the `--only` routes, when given).
- A shot whose fingerprint differs from its baseline's is named per shot and **diffed anyway**, as `compare` does.
- `--concurrency N` takes N shots at once in the capture, instead of the config's [`concurrency`](#the-config-file). A whole number from 1 to 32, else exit 2.
- A changed shot is captured again `--flake-retries` times (default `flake.retries` in the config, else 2). A shot that differs from itself is marked flaky in the index, with the flake report beside it.
- stdout is the counts (`N changed, N unchanged, N new, N removed`), the `changed:` / `new:` / `removed:` name groups as `compare` prints them (capped at 10 each, `+N more`), a `fingerprint:` line when any differ, one `flaky:` line per flaky shot, `measured locally: a preview, nothing uploaded`, and `report: file://…`. `--json` prints `{ measured: "local", uploaded: false, git, counts, report, flakeReport, dirs, shots, timings }`, where `counts.removed` is `null` (and stdout says `removed not reported by this server` in place of `N removed`) when the server does not report what it would remove, as one from before ob 1732 does not, and each shot has its `status`, `changedPixels`, `regions`, `mismatch`, `flaky` and absolute file paths.
- Exit 0 whether or not anything changed. Exit 2 on a usage error, 3 when the server refuses the token or cannot be reached, 1 when the capture fails.

### Reviewing the review app with itself

`bun run dogfood:upload` (in `apps/web`) captures the review app's own project, build, shot and commit review pages, light and dark, from a local build, and uploads them, so a UI change to `apps/web` is a build to review in our own workspace. CI runs it too: the `visual` job in `.github/workflows/ci.yml` uploads to the hosted app at `https://pixelslash.dev` on every pull request that changes the web app (with `--branch`, `--pr` and `--base` from the pull request) and on every push to `main` (`--branch main`, the baseline every pull request is compared with). The PixelSlash check on a pull request comes from that build. Without the `PIXELSLASH_TOKEN` secret (a fork's pull request) it prints `visual: no PIXELSLASH_TOKEN, skipping the upload` and passes, and it is not a required check.

```bash
PIXELSLASH_SERVER=https://<server> PIXELSLASH_TOKEN_FILE=<path to a project's CI token> \
  bun run dogfood:upload -- --branch NAME [--base main] [--pr N]
```

- Both variables are required (use an absolute token path; a `~` in the value is not expanded) and nothing is hard-coded: the shots go only to the server named, and the token file is given to the CLI as `--token-path` (nothing here reads it, and it is never in git). The script is one `package.json` line over `pixelslash capture --upload`; the shot dir `.wrangler/dogfood-snapshots` is cleared on every run.
- The capture is `apps/web/e2e/dogfood-review.config.ts`: the same `start` and `setup` as the organizations-page dogfood (`dogfood-orgs.config.ts`), over the fixed seed in `dogfood-seed.ts`, whose shots now have real PNGs (`dogfood-images.ts`, written to the local bucket by the setup) so the build and shot pages render. Six shots: three pages × two themes. It shares `.wrangler/e2e` and `dist/` with the e2e suite, so do not run it while `moon run web:test-e2e` runs.
- Upload once from the commit you compare against with `--branch main`, then from the branch: the server's baseline rules above apply, and only the pages a change touched land in Changed. Capture outside the pinned image records a `bare` fingerprint, so compare like with like: shots from the same machine, or the pinned image on both sides.

## Environment variables

Every environment variable the CLI and its packages read. None is always required: an unset variable falls back to the default below, or, where there is no default, the command that needs it says so and exits 2. A flag always beats the variable of the same job. In CI, the two that matter most are the server and the token:

```sh
export PIXELSLASH_SERVER=https://review.example.com
export PIXELSLASH_TOKEN="$REVIEW_TOKEN"   # from the CI's secret store, never git
pixelslash upload pixelslash-snapshots --wait
```

| Variable | What it does | Default |
| --- | --- | --- |
| `PIXELSLASH_DIFF_CORES` | How many local comparisons (pixel diffs) run at once, each on its own core: a whole number from 1 to 32, anything else exit 2 naming the variable. `1` diffs in-process, one at a time. Covers `compare`, `check`, `dev`, a PNG pair or `--routes` run, `upload`'s measure and the flake re-checks; not the review server's diff, and not the capture (that is [`concurrency`](#the-config-file)). | unset or empty: the free cores, at most 10, at least 1 (as `concurrency`) |
| `PIXELSLASH_RENDER_SANDBOX` | The dedicated self-hosted renderer and its preflight set this to `1` to enable the Chromium sandbox. | unset |
| `PIXELSLASH_SERVER` | The review server's URL, for `upload`, `status`, `login`, `init`, `check` and the other commands that talk to one. `--server` wins; the config's `upload.server` is the fallback. | unset |
| `PIXELSLASH_TOKEN` | The token for that server (a CI token `psci_…`, an org token `psorg_…` or a personal token `psu_…`). Read after `--token-path` and before the token `pixelslash login` stored. Never put it in git. | unset |
| `FIGMA_TOKEN` | A Figma personal access token, for `--file FILE_KEY` runs and for Figma refs in `pixelslash dev`. `--token-path` and `--figma-token-path` win. Only the token and the file or node ids go to Figma. | unset (`dev` skips a Figma ref; a `--file` run stops and asks for a token) |
| `PIXELSLASH_SENTRY_DSN` | The Sentry DSN crashes and `UPLOAD FAILED` runs are reported to. See [Error reporting](#error-reporting-opt-in). | unset (no reporting, no SDK loaded) |
| `PIXELSLASH_SENTRY_ENVIRONMENT` | The environment tag on an error report. | `cli` |
| `PIXELSLASH_IMAGE_DIGEST` | The pinned capture image's digest, which a shot's [fingerprint](#the-manifest-and-the-fingerprint) records as `image`. Pass it with `-e` when you run the image. | unset |
| `PIXELSLASH_IMAGE_VERSION` | The image's version, recorded as `version:<it>` when no digest is set. The capture image sets it. | unset (the fingerprint is `bare`) |
| `PIXELSLASH_SNAPSHOT_DIR` | The directory `snapshot()` writes to in your own [Playwright tests](#snapshots-from-your-own-playwright-tests), when the call passes no `dir`. | `pixelslash-snapshots` |
| `XDG_CONFIG_HOME` | Where `pixelslash login` keeps its token file: `$XDG_CONFIG_HOME/pixelslash/credentials.json`. | `~/.config` |
| `HOME` | The home directory the credentials file falls back to when `XDG_CONFIG_HOME` is unset. | the OS's home directory |
| `GITHUB_HEAD_REF` | The branch an upload names, in a GitHub Actions pull request run. `--branch` wins. | unset (then `GITHUB_REF_NAME`, then the checked-out branch) |
| `GITHUB_REF_NAME` | The branch an upload names when `GITHUB_HEAD_REF` is unset. | unset |
| `GITHUB_REF` | The pull request number an upload names, read from `refs/pull/N/…`. `--pr` wins. | unset (no pull request) |
| `GITHUB_RUN_ID` | The CI run an upload names (`ciRunId`) when `GITHUB_EVENT_NAME` is `pull_request`, `pull_request_target` or `push`, so the server orders a pull request's heads by the run each push started, not by which run uploaded first. Anything but a positive whole number is ignored. | unset (heads ordered by arrival) |
| `GITHUB_EVENT_NAME` | The trigger of the run. A `workflow_run` run names the run it follows (from `GITHUB_EVENT_PATH`) when one of those three triggers started it; any other trigger but the three above names no run. | unset (no run id sent) |
| `GITHUB_EVENT_PATH` | The event payload of a `workflow_run` run, read for `workflow_run.id` and `workflow_run.event`. Unreadable, without that id, or naming another trigger, sends no run id. | unset |

## API

Everything under `/api/v1` is one JSON API, for the CLI, the MCP server and any other integration. Ask who you are:

```sh
curl -H "Authorization: Bearer $PIXELSLASH_TOKEN" "$PIXELSLASH_SERVER/api/v1/me"
```

Send the token as `Authorization: Bearer <token>`. There are three kinds, and the server's own fourth:

- A **CI token** (`psci_…`) reaches its one project and that project's subprojects. A subproject has no CI token of its own.
- An **org token** (`psorg_…`, issued by an owner of the org under Organizations → Tokens) reaches every project of its org and nothing else. It names the project in the request, as a personal token does, and can create one by name (`POST /api/v1/projects`). An upload never creates a project: an unknown project is a 404.
- A **personal token** (`psu_…`) acts as its user and reaches every project of that user's orgs.
- A **render token** (`psr_…`) is not issued to anyone: the server hands one to its renderer with each bundle build. It reaches that one build's `bundle`, `render`, `render-error`, `baselines`, `known`, `snapshots`, `snapshots/batch` and `finalize` paths and nothing else (any other path is a 404), and it stops working once the build is `passed`, `changes` or `failed`, or older than an abandoned build (it still answers on a `processing` or `errored` build, so a finalise or a render error the renderer retries after a lost reply gets the build's answer, which changes nothing). A CI, org or personal token never reaches `GET …/bundle`, `GET …/render` or `POST …/render-error` (a 404).
- A project, build or snapshot the token cannot reach is a **404**, never a 403, so a 404 does not tell you whether the id exists.

**`/api/v1` can still change.** PixelSlash is in alpha: a field or an endpoint may be renamed, retyped or removed between versions, and the path stays `/api/v1` until a 2.0 release. A change that breaks a client is marked with `!` in its commit subject. Clients should ignore fields they do not know.

| Request | Auth | Query or body | Reply |
| --- | --- | --- | --- |
| `GET /api/v1/me` | CI, org or personal | n/a | `200 { kind: "user", user: { id, login, name } }`, `200 { kind: "ci", projectId }` or `200 { kind: "org-ci", orgId }` |
| `POST /api/v1/builds` | CI, org or personal | JSON `{ commitSha, branch, mergeBaseSha?, ancestorShas? (≤200, more is a 400), prNumber?, ciRunId? (a positive integer, the id of the CI run the push started: the CLI sends a `pull_request` or `push` run's `GITHUB_RUN_ID`, or the run a `workflow_run` run follows, and none for other triggers), projectId?, clientDiff?, brief? }`; `brief` is trimmed and at most 4000 characters (422 otherwise); `projectId` is required with a personal or org token, and may name a subproject; `subproject?` names a subproject of that project (or of the CI token's) to open the build in, and an unknown one is a 404 with `code: "unknown_subproject"` (no build is made, and an upload never makes a subproject); `reuseCommit?` (a full SHA) makes a build of the default branch (400 on another) from the newest build of the same project at that commit, `passed` at once with that build's shots as its own, and is a 409 that says why when that build is missing, not passed, or holds no shots or native ones; the client checks that both commits hold the same files; `skipped?: true` records a run that captured nothing on purpose, a build that is `passed` at once with no shots and never a baseline, which needs no snapshots or finalize, unless that project already has a build at `commitSha` past `uploading`, which is then returned as it is; a `ci` project needs `clientDiff: true` (426 otherwise); `render?: { kind: "bundle", plan }` opens a build the server renders (`upload --bundle`): `plan` is the config's `storybook` block and the settings it renders by, at most 64 KiB as JSON (422 otherwise), and a server with no renderer, or a `ci` project, is a 409; a build with `prNumber` ends every bundle build of that pull request still `uploading` at an older head, in the project, its parent and their subprojects (older: that build's `ciRunId` is lower than this build's, so a force-push back to an earlier commit is newer again, or, when either has none, that commit's first build on the pull request came before this commit's first), `errored` with `superseded: commit <sha> of pull request #<n> is a newer head, so this build was not rendered`, drops their bundles and tells the renderer to drop their jobs; a client capture's build is never ended | `201 { id, diffLocation, settlesUnchanged: true }` (`settlesUnchanged`: `snapshots/batch` takes `onlyUnchanged`), with `reuseCommit`, `201 { id, status: "passed", diffLocation }`, and with `skipped`, `201 { id, status: "passed", skipped: true, diffLocation }`, or `200 { id, status, skipped: false, diffLocation }` for the build already at the commit |
| `POST /api/v1/builds/:id/baselines` | CI, org or personal | JSON `{ keys: [{ name, platform, browser, viewport, theme, fingerprint? }] }` (≤2000): `fingerprint` is the shot's, as in the manifest; with it, a pick from another environment gives way to main's shot when main's matches | `200 { diff_location, settles_same_bytes, baselines: [pick] }`, one per key, in order |
| `POST /api/v1/baselines` | CI, org or personal | JSON `{ keys, commitSha, branch, mergeBaseSha?, ancestorShas?, projectId? }`: the pick a build at this commit would get now; creates nothing | `200 { diff_location, settles_same_bytes, baselines: [pick], removed: [{ name, platform, browser, viewport, theme }] }`: `removed` is what the baseline build holds and no key asked about |
| `POST /api/v1/builds/:id/known` | CI, org or personal | JSON `{ sha256: [hex, …] }`: the sha256 of PNGs the client holds, 64 lowercase hex characters each, at most 1000 (more, or a malformed hash, is a 400); an upload endpoint, so its errors are `{ "error": "message" }` | `200 { known: [hex, …] }`: the hashes asked for that a snapshot of the build's **project** holds, in a build that is no longer `uploading`, in the order asked and each once. Another project's or another org's PNG is never named |
| `POST /api/v1/builds/:id/snapshots/batch` | CI, org or personal | JSON `{ snapshots: [meta, …], onlyUnchanged? }`, at most 1000 shots (more is a 400): each `meta` is the `PUT` snapshot's `meta` with `sha256` required (64 lowercase hex characters), so a shot is stored with an image a finished build of the project already holds. One invalid item is a 400 for the whole request, naming the item (`snapshots[3]: …`), and nothing is written. With `onlyUnchanged: true` (to a server whose open reply says `settlesUnchanged`) only the shots that are their baselines over again are stored, and the client sends the others itself. An item with a `flake` or `ci` member is invalid: a shot with a flake record or CI results goes by its own `PUT`. An upload endpoint, so its errors are `{ "error": "message" }`; a build that is no longer `uploading` is a 409 | `200 { stored, missing: [hex, …], unchanged: [index, …] }`: `stored` is how many shots were written, `unchanged` the places in `snapshots` of the shots stored as their baselines over again, `missing` the hashes the project no longer holds, whose shots were not stored: send each with the `PUT` and its `file`. Without `onlyUnchanged`, every other shot is stored as the `PUT` stores it by hash (same row, same flake label), and a shot sent again replaces the earlier one |
| `PUT /api/v1/builds/:id/snapshots` | CI, org or personal | multipart: `meta` (JSON `{ name, platform, browser, viewport, theme, tags, diff?, ignore?, fingerprint, flaky?, ci?, flake?, changeNote?, composition?, a11y?, sha256? }`), `file` (PNG, ≤32 MiB; **or** `meta.sha256` with no `file`, which stores the shot with the image a finished build of the project already holds: every other part is stored as for a shot sent with its file, and no PNG is written. A hash the project does not hold is a `409` with `code: "image_unknown"`; send the shot with its `file`. A `sha256` sent beside a `file` is ignored: the server hashes the bytes it received); in a `ci` project, one `diff:<baselineId>` mask PNG per result in `ci`; for a flaky shot, one `flake:<run>` PNG per re-capture (≤32 MiB each, counted in the request's size cap); optional `metrics`, the shot's [layout metrics file](metrics.md) (JSON, ≤1 MiB; a malformed or oversize one is a 400 naming the field) | `200 { id }` |
| `POST /api/v1/builds/:id/finalize` | CI, org or personal | JSON `{ snapshots: N, timings? }`: `timings` is the CLI's [step timings](#step-timings), optional and stored as sent when well formed; on a bundle build, `{ render: true }` hands the build to the renderer instead (a 400 before the bundle is sent, a 502 when the renderer does not take it, and the build stays `uploading`) | `200 { id, status, error, unmeasured, web_url }`: `web_url` is the build's page in the web app, which the CLI prints when it fails an upload on an `errored` build; with `render: true`, `200 { id, status: "uploading" }` |
| `PUT /api/v1/builds/:id/bundle` | CI, org or personal | the gzipped tar of a Storybook build, `index.json` first, at most 64 MiB; only on a bundle build that is `uploading` (400 otherwise, and a bundle without its index first is a 400 starting `bundle: `). An upload endpoint, so its errors are `{ "error": "message" }`. Sent again, it replaces the earlier one | `200 { id, stories, bytes }`: `stories` is how many stories its index names |
| `GET /api/v1/builds/:id/bundle` | render | n/a | `200` the bundle as sent, `application/gzip` |
| `GET /api/v1/builds/:id/render` | render | n/a | `200 { id, plan }`: the render plan the build was opened with; a build no longer `uploading` (superseded, or errored) is a 400, so a renderer that missed the cancel renders nothing |
| `POST /api/v1/builds/:id/render-error` | render | JSON `{ error }`: why the render failed | `200 { id, status }`: a build still uploading is `errored`, its error `render failed: <error>`, and its bundle is deleted; one whose finalise landed first is left as it is, its own status answered |
| `GET /api/v1/projects` | CI, org or personal | n/a | `200 { projects: [project], next_cursor: null }`: a personal token's projects, ordered by org then name; an org token's org's; a CI token's project and its subprojects. Each row's `parent_project_id` is the top-level project a subproject belongs to, `null` for a top-level project |
| `POST /api/v1/orgs` | personal | JSON `{ name }` only, 1 to 100 characters after trimming. Missing or invalid token returns 401, CI or org token 403, invalid body 400 | `201 { api_version, id, name, created: true }` with the caller as owner, or 200 with `created: false` for one owned match. An ambiguous or non-owner match returns 409 |
| `POST /api/v1/projects` | org or personal | JSON `{ name, org?, parent? }`: `name` is 1 to 100 characters; `org` (an id or exact name) is needed only when a personal token belongs to several orgs, and an org token's is its own; `parent` (an id, or the exact name of a top-level project in the org) makes the project a subproject of it, named uniquely under it. A subproject as `parent` is a 400 (depth is two); an unknown one a 404 | `201 { …project, created: true }` for a new project, `200 { …project, created: false }` for the one of that name already in the org (idempotent). A project's `ci` token is a 403; an unknown `org` a 404 |
| `GET /api/v1/projects/:id/builds` | CI, org or personal | `branch?`, `status?` (`uploading`, `processing`, `changes`, `passed`, `failed`, `errored`), `limit?`, `cursor?` | `200 { builds: [build], next_cursor }`, newest first |
| `GET /api/v1/builds/:id` | CI, org or personal | n/a | `200 { build: { …build, snapshots: [snapshot], twins? } }`, snapshots in review order. A snapshot also carries `device` (the device label of a native shot, else `null`) and `scale` (its device pixel ratio, else `null`). `twins` pairs the build's shots with the same name and theme on another platform ([Twins](#twins-across-platforms)); it is **absent** unless a second platform is in play, so a web-only build's reply is unchanged |
| `GET /api/v1/builds/:id/parity` | CI, org or personal | `name`, `theme` (both required) | `200 { name, theme, columns, metrics, web_url }`: the [parity view](#parity-view) of one snapshot key of the build; 400 without `name` and `theme`, 404 when the build holds no shot under the key |
| `PUT /api/v1/projects/:id/twin` | personal | JSON `{ twin_project_id }`: another project of the same org, or `null` to clear the link | `200 { project }`, with `twin_project_id` set. A project of another org, an unknown project or the project itself is a 400; a project the user is not a member of is a 404; a CI or org token is a 403 |
| `GET /api/v1/snapshots/:id` | CI, org or personal | n/a | `200 { snapshot: { …snapshot, images: { head, baseline, diff } } }` |
| `GET /api/v1/projects/:id/detection-flags` | CI, org or personal | `limit?`, `cursor?` | `200 { detection_flags: [flag], next_cursor }`, newest first: the mis-detections reviewers flagged on the snapshot page |
| `POST /api/v1/detection-flags/:id/exported` | personal | n/a | `200 { detection_flag: flag }`, with `exported_at` set: the flag was turned into a bench case (`bun run bench:import-flags`); marking it again keeps the first time, and a CI token gets 403 |
| `GET /api/v1/projects/:id/stale` | CI, org or personal | `platform?` (`android` or `ios`; anything else is a 400) | `200 { stale: [item], next_cursor: null }`: the project's [stale twins](#stale-twins), each `{ name, theme, platform, sentence, cause, shots }`; a CI token reads its own project only. With `platform` also `baselines: { platform, linked: [entry] }`, the accepted baseline pairs for `parity --release` |
| `GET /api/v1/projects/:id/flakes` | CI, org or personal | n/a | `200 { flakes: [flake], next_cursor: null }`, open ones first, then the most recently changed |
| `POST /api/v1/flakes/:id/resolve` | personal | JSON `{ note? }` (≤200 characters) | `200 { flake }`, with `resolved_by` the token's user; resolving a flake that is already resolved changes nothing and keeps the first resolver, time and note; a CI token gets 403 |
| `POST /api/v1/snapshots/:id/review` | personal | JSON `{ state }`, `"accepted"` or `"rejected"` (anything else is a 400) | `200 { status, build_ids }`: the web app's accept or reject, recorded under the token's user (the shot's `reviewed_by`), reaching the other builds that carry the same change, and syncing the PR's PixelSlash status. `status` is the build's verdict after the write (`changes`, `passed` or `failed`); `build_ids` are the builds it moved, the shot's build first, then the carried builds and those a rejected masked match reaches behind it. A CI or org token gets 403; a shot of a project the user is not a member of is a 404; a shot of a build that is not `changes` or `passed` is a 409 |
| `POST /api/v1/builds/:id/accept-all` | personal | n/a | `200 { status, build_ids }`, as above: the web app's **Accept all**. A skipped flaky shot is left as it is. A build with a rejected shot is `failed` and cannot be accepted (409), nor can a build that is not `changes` or `passed`. A CI or org token gets 403; a build of a project the user is not a member of is a 404 |
| `GET /api/v1/orgs/:id/export` | personal | n/a | `200` a JSON download (`Content-Disposition: attachment`, `Cache-Control: no-store`), the same file the organizations page's **Export JSON** saves: `{ version: 1, exportedAt, org: { id, name }, projects: [{ id, name, githubRepo, defaultBranch, createdAt, config, flakes, builds: [{ id, branch, commitSha, status, createdAt, finishedAt, decidedAt, shots }] }] }`. `config` is the review UI's overrides and ignore boxes as `pixelslash.config.json` routes; each shot carries its key, `diffStatus` (`unchanged` for a shot held as its baseline), `baselineSnapshotId`, `reviewState`, `reviewedAt` and `reviewer`. Records only: no images, blob keys or tokens. The file carries its own `version`, not `api_version`. It is sent as it is read: a read that fails midway breaks off the download, so a file that arrives whole was read to the end. A build deleted during the download, by retention for example, is left out. Only an owner exports: a member who is not an owner, or a CI or org token, is a 403; a non-member or a deleted org a 404 |

There are no write endpoints besides the four upload ones, creating an organization (`POST /api/v1/orgs`), creating a project by name (`POST /api/v1/projects`), linking a twin project (`PUT /api/v1/projects/:id/twin`), resolving a flake, marking a detection flag exported, and the two review decisions (`snapshots/:id/review`, `builds/:id/accept-all`), which take a personal token as the web app takes a signed-in person. The two `baselines` endpoints are `POST` only because they take a list; they change nothing.

**The upload endpoints** (`me`, `builds`, `known`, `snapshots`, `finalize`) are the ones the shipped CLI speaks. They keep their camelCase keys, carry no `api_version`, and answer an error as `{ "error": "<message>" }`. The errors a client acts on beside their status also carry a `code` next to the message: `image_unknown` (a `409` on a snapshot sent by hash, above) and `unknown_subproject` (a `404` on `POST /api/v1/builds` whose `subproject` names none) and `plan_limit` (a `402` on `POST /api/v1/builds` or `finalize` when the org's plan refuses it: its builds a day or changed shots a month are used up, or the build holds more shots than the plan allows; the message names the limit and when it resets, and the CLI prints it and does not retry). A client that ignores `code` reads the same answer as before.

**The read endpoints** (`projects`, `builds` lists and reads, `snapshots`, `detection-flags`, `flakes`, `baselines`), resolving a flake, marking a flag exported and the review decisions use snake_case keys, and every reply carries `"api_version": 1`. An error is:

```json
{ "api_version": 1, "error": { "code": "not_found", "message": "build not found" } }
```

| Status | `code` | When |
| --- | --- | --- |
| 400 | `bad_request` | a bad `status`, `limit` or `cursor`, or a `twin_project_id` that is not a project of the same org |
| 400 | `inherited_from_parent` | a write of a setting a subproject reads from its parent (repo, PR comment switch, default branch, model, CI tokens) |
| 401 | `unauthorized` | a missing, wrong, expired or revoked token |
| 403 | `forbidden` | a CI or org token resolving a flake, marking a flag exported, linking a twin project or exporting an org (only a person does), or a member who is not an owner exporting an org |
| 404 | `not_found` | an unknown path, or an id the token cannot reach |
| 404 | `unknown_subproject` | `POST /api/v1/builds` with a `subproject` the project does not have |
| 405 | `method_not_allowed` | a path that exists, with another method |
| 426 | `cli_outdated` | the CLI is older than the server takes (below) |
| 429 | `rate_limited` | too many requests from one token (or, for a refused token, one IP); wait and retry (below) |

The upload endpoints also answer 409 (a write to a finalised build, or a finalise whose count is wrong) 413 (a PNG over 32 MiB) and 422 (a brief over 4000 characters); their codes are `conflict`, `too_large` and `unprocessable` if a read endpoint ever needs them.

**Server-Timing.** Every `/api/v1` answer, an error the API answers too, carries a standard `Server-Timing` header (`auth;dur=1.2, db;dur=3, total;dur=9`, milliseconds) naming where the server spent the request. It is additive: no body or status changes with it, and a client that ignores it reads the same answer. The CLI folds it into the upload's request batches (`server`, [Step timings](#step-timings)).

**Rate limits.** On Cloudflare, every endpoint counts requests per token, and a refused token's per client IP, against the `API_RATE_LIMIT` binding in `apps/web/wrangler.jsonc` (3000 a minute, far above an upload's pace). Over it, the answer is **429** with `Retry-After: 60`; on a read endpoint the code is `rate_limited`, on an upload endpoint the message is the plain-string error. The CLI's reads wait as long as `Retry-After` asks, at most 60 seconds in all per read, and try again. A self-host without the binding is never limited.

**Pagination.** A list that can grow (`builds`, `detection-flags`) returns at most `limit` rows (default 50, at most 100) and a `next_cursor`. Pass it back as `cursor` with the same filters for the next page. `next_cursor` is `null` on the last page. A cursor is opaque: a malformed one is a 400. `projects` is not paginated yet: its length is the projects of your orgs, and its `next_cursor` is always `null`, so a client that follows it keeps working when it is.

**The CLI version.** The CLI sends `User-Agent: pixelslash/<version>`. A server whose `MIN_CLI_VERSION` var is set (`x.y.z`, in `wrangler.jsonc`; empty takes any) refuses an older CLI on every endpoint with **426**, before it checks the token. The message is `upgrade the CLI: this server needs pixelslash <x.y.z> or newer`. On a read endpoint the code is `cli_outdated`; on an upload endpoint the message is the plain-string error. Any other client is never refused for its User-Agent, and neither is a CLI from before the User-Agent was sent (it reads as another client).

A **project**:

```json
{
  "id": "…",
  "name": "web",
  "org": { "id": "…", "name": "Acme" },
  "default_branch": "main",
  "twin_project_id": null,
  "parent_project_id": null,
  "created_at": "2026-10-22T09:00:00.000Z",
  "web_url": "https://<server>/projects/…"
}
```

A **build**. `counts` has one count per group (`changed`, `new`, `removed`, `unchanged`, `rebaseline`, `unmeasured`), one per review state (`pending`, `accepted`, `rejected`), `to_review`: the shots still waiting for a decision, `skipped_flaky`: the changes on flaky shots whose policy is `skip`, which wait for no one, and `against_main`: `{ changed, new }`, what the build changes against main as the build page's tabs count it. A shot carried from main is `unchanged` in the groups above and is counted in `against_main`, so read `against_main` to summarise what a build changes against main and `to_review` for what still waits. Builds have no sequence number; `id` and `created_at` identify one.

```json
{
  "id": "…",
  "project_id": "…",
  "branch": "feature",
  "commit_sha": "4f2c…",
  "pr_number": 42,
  "status": "changes",
  "error": null,
  "counts": {
    "changed": 1, "new": 1, "removed": 1, "unchanged": 1, "rebaseline": 0, "unmeasured": 0,
    "pending": 4, "accepted": 0, "rejected": 0, "to_review": 1, "skipped_flaky": 0,
    "against_main": { "changed": 1, "new": 1 }
  },
  "created_at": "2026-10-22T09:00:00.000Z",
  "web_url": "https://<server>/projects/…/builds/…"
}
```

A **snapshot**:

- `group` is the section the build page shows it under.
- `awaits_decision` is whether it still counts toward `to_review`.
- `awaits_reason` is why an unchanged shot waits for a reviewer: `"carried"` for one that carries an open change from an earlier build (`carried_from` names it) or its own open difference from main (`carried_from` names the shot itself), also when its twin is stale; `"stale"` for a native shot whose web twin changed and was accepted since a native shot was last accepted ([Stale twins](#stale-twins)); `null` for every other shot.
- `carried_from` is set on an unchanged shot that carries an open change from an earlier build (see "What a shot is compared against" above), and names the shot, the build and the commit that measured the change. On a shot that carries its own difference from main it names that shot, with its own build and commit.
- `approved_earlier` is set on an unchanged shot whose change was already accepted on this branch.
- `flake_id` is the flake the shot is labelled with, or `null`; `flaky_policy` is the policy it was sent with (`review`, `skip`, or `null` for none, which is `review`); `skipped_flaky` is whether its change is skipped as flaky (see "Flaky shots").
- `diff_result` is `null` until the diff has measured it. Its regions are in image px. A region's `kind` is `change`, `noise`, `shift` or `moved`; `move` is `{ dx, dy, from: { x, y, w, h } }` on a `moved` region ([Moved blocks](#moved-blocks)) and `null` on every other.

```json
{
  "id": "…",
  "build_id": "…",
  "name": "about",
  "platform": "linux",
  "browser": "chromium",
  "viewport": "1280x720",
  "theme": "light",
  "tags": [],
  "group": "changed",
  "diff_status": "changed",
  "diff_result": {
    "changed_pixels": 144, "antialiased_pixels": 0, "ignored_pixels": 0, "ignored": [], "specks": 0,
    "regions": [{ "x": 8, "y": 8, "w": 12, "h": 12, "changed_pixels": 144, "antialiased_pixels": 0, "kind": "change", "why": null, "move": null }],
    "width": 1280, "height": 720, "main_width": 1280, "main_height": 720,
    "branch_width": 1280, "branch_height": 720, "size_changed": false
  },
  "rebaseline_needed": false,
  "review_state": "accepted",
  "reviewed_by": "ada",
  "reviewed_at": "2026-10-22T09:05:00.000Z",
  "awaits_decision": false,
  "awaits_reason": null,
  "carried_from": null,
  "approved_earlier": null,
  "flake_id": null,
  "flaky_policy": "review",
  "skipped_flaky": false,
  "measured_by": "ci",
  "engine_version": "0.1.0",
  "diff_error": null,
  "created_at": "2026-10-22T09:00:00.000Z",
  "web_url": "https://<server>/projects/…/builds/…/snapshots/…"
}
```

`measured_by` is `ci` or `server`: who measured `diff_result`. A `ci` project's shot reads `server` when it was sent with no result because its bytes are its baseline's. `engine_version` is the engine that measured it. Both are `null` on a shot that was not measured or that was measured before this field existed. `diff_error` names why a `ci` project's result for the shot was refused (see "Where the diff runs"), and is otherwise `null`.

`carried_from` is `{ snapshot_id, build_id, commit_sha }`; `build_id` and `commit_sha` are `null` once that shot is gone. `approved_earlier` is `{ snapshot_id, build_id, commit_sha, reviewed_by, reviewed_at, default_branch }`.

`GET /api/v1/snapshots/:id` adds `images`: absolute URLs to the head shot, the baseline it was compared against, and the diff overlay. They go through the app's signed image route, need no token, and **expire after 5 minutes**: read the snapshot again for fresh ones. `baseline` and `diff` are `null` when there is none (a new shot, or one not yet measured).

`GET /api/v1/snapshots/:id` also adds `metrics_url`: a signed URL (the same route and 5-minute expiry as `images`) to the snapshot's [layout metrics file](metrics.md), or `null` when it has none.

A **pick** (from either `baselines` endpoint):

```json
{
  "key": { "name": "home", "platform": "linux", "browser": "chromium", "viewport": "1280x720", "theme": "light" },
  "baseline": {
    "id": "…",
    "image_url": "https://<server>/images/…",
    "fingerprint": { "image": "…", "browser": "…", "fonts": "…" },
    "ignore": [{ "x": 0, "y": 0, "width": 10, "height": 10 }],
    "sha256": "…"
  },
  "carry": null,
  "accepted": null
}
```

- `baseline` is `null` for a new shot.
- `image_url` expires after 6 hours, the longest a GitHub Actions job runs: a client asks for every pick when the build opens and may reach a shot's baseline much later. Ask again for a fresh one.
- `sha256` is the sha256 of the baseline's PNG (64 lowercase hex characters), or `null` for a shot stored before the server hashed uploads. It is also on `accepted`. A client whose own shot has the same hash holds the same bytes and need not fetch the image; with a `null` or absent `sha256` it fetches.
- `settles_same_bytes`, beside `diff_location` in the reply, is `true` when the server settles such a shot by hash itself. A client of a `ci` project may then send the shot with no result. Without the field it must send one.
- A shot is compared only when its fingerprint matches `fingerprint`.
- The thresholds are the shot's own diff options as uploaded, so they are not in the reply.
- `carry` is set when `baseline` holds an open change (ob 1712). A shot identical to `baseline` carries that change. A shot that differs from it is measured against `accepted` instead, which has the same shape as `baseline`, or is `null` when there is none.

A **detection flag**:

```json
{
  "id": "…",
  "kind": "missed",
  "note": "button moved",
  "rect": { "x": 1, "y": 2, "w": 3, "h": 4 },
  "by": "ada",
  "snapshot": { "id": "…", "name": "home", "platform": "linux", "browser": "chromium", "viewport": "1280x720", "theme": "light" },
  "build": { "id": "…", "branch": "feature", "commit_sha": "4f2c…" },
  "measured": { "diff_status": "unchanged", "changed_pixels": 0 },
  "images": { "head": "https://<server>/images/…", "baseline": "…", "diff": null },
  "created_at": "2026-10-22T09:00:00.000Z",
  "updated_at": "2026-10-22T09:00:00.000Z",
  "exported_at": null,
  "web_url": "https://<server>/projects/…/builds/…/snapshots/…"
}
```

`kind` is `missed` (a change the diff did not mark) or `false_positive` (one it marked that is not a change). `rect` is the box drawn on the shot, or `null`. `exported_at` is when the flag was turned into a bench case, or `null`; a reviewer editing the flag clears it.

A **flake**:

```json
{
  "id": "…",
  "name": "home", "platform": "linux", "browser": "chromium", "viewport": "1280x720", "theme": "light",
  "status": "open",
  "note": null,
  "created_by": null,
  "created_at": "2026-10-22T09:00:00.000Z",
  "resolved_by": null,
  "resolved_at": null,
  "resolution_note": null,
  "updated_at": "2026-10-22T09:00:00.000Z",
  "evidence": [{
    "build_id": "…", "snapshot_id": "…",
    "runs": 3, "differed": [2], "regions": [{ "run": 2, "regions": [{ "x": 8, "y": 8, "w": 12, "h": 12, "changed_pixels": 144, "antialiased_pixels": 0, "kind": "change", "why": null, "move": null }] }],
    "engine_version": "0.1.0", "policy": "review",
    "at": "2026-10-22T09:00:00.000Z",
    "images": { "head": "https://<server>/images/…", "runs": [{ "run": 2, "url": "https://<server>/images/…" }, { "run": 3, "url": "…" }] },
    "web_url": "https://<server>/projects/…/builds/…/snapshots/…"
  }]
}
```

`status` is `open` or `resolved`. `created_by` is the reviewer who marked it flaky by hand, or `null` when the CLI detected it; a hand mark has no evidence. `evidence` is one entry per build that detected it, oldest first. `images.head` is the run-1 capture the build stored as the shot; `runs` are the re-captures, with the same 5-minute expiry as the snapshot images.

## Local-screenshot dogfood (GTK windows)

Capture two windows with grim (automation is later), then compare:

```bash
grim -g "$(slurp)" /tmp/widget-main.png
grim -g "$(slurp)" /tmp/widget-branch.png
bun run pixelslash -- --live-png /tmp/widget-main.png --local-png /tmp/widget-branch.png --label widget
```

Open the printed `report.html`.

URL pair, no design system (pages already up):

```bash
bun run pixelslash -- --live https://example.com --local http://127.0.0.1:4173 --out .pixelslash
```

Main vs a branch preview, with a design system:

```bash
bun run pixelslash -- --live https://example.com --local http://127.0.0.1:4173 --ds fixtures/ds --out .pixelslash
```

Several routes, no design system (origins already up):

```bash
bun run pixelslash -- --live https://example.com --local http://127.0.0.1:4173 --routes routes.txt --out .pixelslash
```

Several routes, with a design system:

```bash
bun run pixelslash -- --live https://example.com --local http://127.0.0.1:4173 --routes routes.txt --ds fixtures/ds --out .pixelslash
```

Local screenshot shots (no URL, no Playwright, no DS):

```bash
bun run pixelslash -- --live-png main.png --local-png branch.png --out .pixelslash
```

GTK dirs + routes:

```bash
bun run pixelslash -- --live-png-dir shots/main --local-png-dir shots/branch --routes routes.txt --ds fixtures/ds --out .pixelslash
```

`--ds DIR` is in-repo fixture rasters. `--file FILE_KEY` lists Figma components, writes pngs, then the same compare loop. Token from `FIGMA_TOKEN` or `--token-path` (never git).
