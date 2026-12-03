# What it costs to run

What PixelSlash costs you per month, for each way of running it. Every figure is an **estimate in US
dollars**, for one of two example loads:

- **640-shot load:** a Storybook of about 640 shots at about 14 runs a day.
- **64-shot load:** an app of 64 shots (16 routes, 4 variants) at about 13 runs a day.

Month 1 is the first month of use. Month 12 is the twelfth, after a year of stored shots. The
PixelSlash software itself is free of charge; these are the bills from GitHub, Cloudflare or a server host.

| How you run it | 640-shot load, month 1 | 640-shot load, month 12 | 64-shot load, month 1 | 64-shot load, month 12 |
| --- | --- | --- | --- | --- |
| [CLI only, in CI](#cli-only-in-ci) | $3.16 | $6.74 | $2.60 | $3.88 |
| [The pinned capture image in CI](#the-pinned-capture-image-in-ci) | $8.06 | $11.64 | $4.94 | $6.22 |
| [Review app on your own Cloudflare account](#review-app-on-your-own-cloudflare-account) | $9.90 | $11.47 | $7.34 | $7.49 |
| [Review app in Docker on your own server](#review-app-in-docker-on-your-own-server) | $11.42 | $15.29 | $8.87 | $8.87 |

Each cell is the mid estimate, and each sums the GitHub Actions minutes the PixelSlash steps bill.
The first two rows add GitHub's artifact storage for the shots; the Cloudflare row adds the Workers
plan and its usage; the Docker row adds the server and, when the shots outgrow its disk, a volume.
The low to high range for every cell is under [Assumptions](#assumptions).

## CLI only, in CI

The `pixelslash` CLI runs in your own workflow, captures each shot, diffs it against the last main
run's shots and writes `report.html`. Nothing leaves the runner.

- **CI minutes.** On a 2-core Linux runner one run is about 15 seconds of job setup, 0.8 seconds of
  CLI start and about 0.06 seconds per shot at 2 workers: about 55 seconds for 640 shots and 20
  seconds for 64, billed as 1 minute each. At $0.006 a minute that is $2.45 a month (640-shot load,
  408 runs) and $2.34 (64-shot load, 390 runs).
- **Artifact storage.** The main shots the next run diffs against, and the report, have to be kept
  between runs, most simply as an artifact. Both sides' PNGs are about 14 MB a run (640-shot load)
  and 5.3 MB (64-shot load). At GitHub's default 90-day retention that builds to about 17 GB and
  6.1 GB stored once 90 days of runs have piled up, at $0.25 per GB a month: $4.30 and $1.54. Month 1 holds half a
  month of runs on average: $0.72 and $0.26. A shorter `retention-days` on the upload cuts this
  line in proportion.

## The pinned capture image in CI

The same CLI inside `ghcr.io/slashsuite/pixelslash-capture` ([Pin the capture image's
versions](../ci/pin-versions.md)), so main and the branch are shot in the same browser and fonts.
It costs what the CLI-only row costs, plus pulling the image on every run.

- **The image pull.** Version 0.11.0 for linux/amd64 is 21 layers and 798 MB compressed, and
  downloading them alone took 77 seconds on the test machine's connection, before unpacking (measured on 2026-12-03). Pulling from public GHCR is free, but the
  job waits for it: a run becomes about 2 minutes 13 seconds for 640 shots and 1 minute 37 seconds
  for 64, billed as 3 minutes and 2. That adds $4.90 (640-shot load) and $2.34 (64-shot load) a
  month. A runner with a faster link, or the image cached between runs, saves part of it.

## Review app on your own Cloudflare account

The CLI captures in CI and uploads the shots to the review app, deployed to your own Cloudflare
account ([Self-hosting PixelSlash](../../apps/web/SELF-HOST.md)). The server diffs them and keeps
every build for review.

- **CI minutes.** Capture as above, plus the upload. The upload waits while the server diffs: a run
  on a local server took 2.5 seconds for 64 changed shots and 27 seconds for 640. That is about 1
  billed minute a run (64-shot load, $2.34 a month) and 2 (640-shot load, $4.90 a month).
- **Cloudflare.** Workers Paid is $5 a month and its included Workers, D1, R2 and Queues allowances
  cover one team's use for a while: $5.00 in month 1 for both loads, $6.57 (640-shot load) and
  $5.15 (64-shot load) in month 12, once the year's writes and stored shots pass the included
  amounts. Images served to reviewers cost nothing, since R2 egress is free.

## Review app in Docker on your own server

The same review app in one container ([Self-hosting PixelSlash](../../apps/web/SELF-HOST.md)), its
database and shots on one volume, on a server you rent. CI minutes are the Cloudflare row's.

- **The server.** The app used about 300 MB of memory idle and at most 600 MB while two 640-shot
  builds were uploaded and diffed. Twice that peak fits a 2 vCPU, 4 GB server with room to spare,
  and no load here needs more. At a common host's entry plan that is €5.99 a month, $6.53 at the
  ECB reference rate of 2026-11-30. Where that plan is sold out, the next one up (4 vCPU, 8 GB) is €8.99, $9.79.
- **Disk.** The shots and database grow by about 6.4 GB a month (640-shot load) and 1.7 GB (64-shot
  load), as on Cloudflare: every build keeps its own copy of each shot. The entry plan's 40 GB disk
  holds the 64-shot load for a year. The 640-shot load outgrows the 30 GB or so the system leaves
  free in about month 5 and holds about 78 GB by month 12: an 80 GB volume at $0.0484 per GB a month
  adds $3.87.

## Assumptions

Every figure above is an estimate from these numbers. The low and high ranges change the runs a
day, the job length and the stored size together.

**The loads.**

| | 640-shot load | 64-shot load |
| --- | --- | --- |
| Shots per run | 640 (one viewport) | 64 (16 routes, 4 variants) |
| Median PNG size | 11 KB | 41 KB |
| Runs a day, low / mid / high | 9.0 / 13.6 / 18.9 | 7.0 / 13.0 / 17.0 |
| Runs a month at mid (30 days) | 408 | 390 |
| Stored by the review app after 30 days, low / mid / high | 2.3 / 6.4 / 39.2 GB | 0.6 / 1.7 / 8.6 GB |
| Stored by the review app after 365 days, low / mid / high | 27 / 78 / 477 GB | 7.1 / 21 / 104 GB |

**Mid estimate.** The runs a day above, the CI minutes each row names, and every minute and
artifact paid for at list price: the account's included Actions minutes and storage are taken to
be used by its other workflows.

**Low.** Fewest runs, and GitHub Actions free: a public repository, where standard runners and
artifact storage cost nothing, or a private one inside its plan's included usage: $12 of Actions a month on Free and $18 on Team,
which at $0.006 a Linux minute buys 2,000 and 3,000 minutes, and 500 MB and 2 GB of storage. The minutes of every
load fit that allowance; the artifacts of the first two rows do not (about 1.9 GB in month 1 and
11 GB after 90 days at the 640-shot load's low), unless the upload sets a short `retention-days`. The review app on Cloudflare then costs only the Cloudflare bill, and in Docker
only the server.

**High.** Most runs, and slower jobs. The runs a day above make 567 runs a month (640-shot load) and
510 (64-shot load) over 30 days. For the 640-shot load, a job as long as a real Storybook run of
about 640 shots measured in CI: about 6 billed minutes, 8 with the capture image's pull, and 7 with
the upload to the review app, which adds a minute as in the mid case. For the 64-shot load, the
measured time per shot doubled, since a CI runner is slower than the machine it was measured on:
still 1 billed minute, 2 with the pull, and the upload's few seconds fit in that minute, as in the
mid case. Stored shots are Cloudflare's high
case, and the Docker server gets a volume for all of them (rounded up to
10 GB) once they pass 30 GB.

| How you run it | 640-shot, month 1 | 640-shot, month 12 | 64-shot, month 1 | 64-shot, month 12 |
| --- | --- | --- | --- | --- |
| CLI only, in CI | $0 to $21.41 | $0 to $26.38 | $0 to $3.39 | $0 to $5.07 |
| The pinned capture image in CI | $0 to $28.21 | $0 to $33.19 | $0 to $6.45 | $0 to $8.13 |
| Review app on your own Cloudflare account | $5.00 to $34.11 | $5.24 to $59.78 | $5.00 to $8.06 | $5.00 to $9.41 |
| Review app in Docker on your own server | $6.53 to $32.28 | $6.53 to $53.57 | $6.53 to $9.59 | $6.53 to $14.91 |

**How the minutes were measured.** `pixelslash capture --concurrency 2 --json` on test pages at
1280 by 720 (`fixtures/capture`), 1, 64 and 640 shots, read from the CLI's own step timings
([CLI reference](../cli.md#step-timings)): 0.78, 4.4 and 40.2 seconds in total. Real pages take
longer than these test pages, which is what the high case's real CI job allows for. The upload
times and the server's memory come from `pixelslash upload` to the review app's Docker entrypoint
(`apps/web/deploy/docker/start.ts`) run directly on the machine, not in a container, with the server
diff on.

**Not counted.** The rest of your CI job (checkout, install, building the app or Storybook, which
you pay for anyway), larger runners, taxes, and the time anyone spends reviewing.

## Sources

Prices as published on 2026-12-01, the day these figures were worked out. The two GitHub Actions
pages were read again on 2026-12-03.

- GitHub Actions runner prices, Linux 2-core at $0.006 a minute:
  https://docs.github.com/en/billing/reference/actions-runner-pricing
- GitHub Actions included usage, $12 a month on Free and $18 on Team, with 500 MB and 2 GB of
  storage, and storage beyond that at $0.25 per GB a month:
  https://docs.github.com/en/billing/concepts/product-billing/github-actions
- GitHub artifact retention, 90 days by default:
  https://docs.github.com/en/organizations/managing-organization-settings/configuring-the-retention-period-for-github-actions-artifacts-and-logs-in-your-organization
- Cloudflare Workers: https://developers.cloudflare.com/workers/platform/pricing/
- Cloudflare R2: https://developers.cloudflare.com/r2/pricing/
- Cloudflare D1: https://developers.cloudflare.com/d1/platform/pricing/
- Cloudflare Queues: https://developers.cloudflare.com/queues/platform/pricing/
- Server, the 2 vCPU, 4 GB, 40 GB plan (and the 4 vCPU, 8 GB one):
  https://www.hetzner.com/cloud/cost-optimized/
- Volumes, $0.0484 per GB a month: https://www.hetzner.com/cloud/block-storage/
- Euro to dollar, 1.0894 (ECB reference rate of 2026-11-30):
  https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/eurofxref-graph-usd.en.html

The Cloudflare figures come from a model of the review app's storage and requests per run, built
from the code and these price pages on 2026-11-11 and checked against them again on 2026-12-01.
