import { readFileSync, readdirSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, open, test } from "./fixtures";
import { SHA_MAIN, SHA_WORK, explained, uploadBuild } from "./api-upload";
import { type Block, png } from "./png";
import { SERVER, SERVER_PORT, STUB } from "./ports";

/**
 * PS-200's measurement, not a test: replays an upload burst of full-page shots (a main build, then
 * a branch build the server diffs in its finalise) and prints workerd's resident memory as it
 * goes. It is skipped unless `PIXELSLASH_RSS_BURST` is set (the shot count, e.g. 50), so the gate
 * never runs it: `PIXELSLASH_RSS_BURST=50 bunx playwright test rss-burst` from `apps/web`.
 * Linux only (/proc).
 *
 * PS-203 added the diff's time. The diff runs in workerd, as everywhere; with the e2e build's
 * pixel limit (`DIFF_LIMIT_MPX`) unless `PIXELSLASH_E2E_DIFF_LIMIT_MPX` says otherwise. A finalise
 * stops at the Worker's diff budget, so the branch build is finalised again until nothing is left
 * unmeasured, as the CLI does; `diffSeconds` is the branch upload less the main one (the same PUTs,
 * no diff).
 *
 * PS-206 added a GET / probe during the burst, vite preview's RSS (it shares workerd's cgroup on
 * the LAN box), and `PIXELSLASH_RSS_MODEL=1`: the project gets the e2e stub's model, so each changed
 * shot is explained off the queue, and the run samples until every shot is.
 */

const COUNT = Number(process.env["PIXELSLASH_RSS_BURST"] ?? 0);
const WIDTH = 1280;
const HEIGHT = Number(process.env["PIXELSLASH_RSS_HEIGHT"] ?? 5000);
const MODEL = process.env["PIXELSLASH_RSS_MODEL"] === "1";

/** The resident MB of every `comm` process this run started: its env holds `marker`, its argv `arg`. */
function rssMb(comm: string, marker: string, arg = ""): number {
  let kb = 0;
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    try {
      if (!readFileSync(`/proc/${pid}/comm`, "utf8").startsWith(comm)) continue;
      const environ = readFileSync(`/proc/${pid}/environ`, "utf8");
      if (!environ.includes(marker)) continue;
      if (!readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(arg)) continue;
      kb += Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0);
    } catch {
      // The process ended between the listing and the read.
    }
  }
  return Math.round(kb / 1024);
}

/** Every workerd this run started (they inherit its port from the env). */
const workerdRssMb = () => rssMb("workerd", `PIXELSLASH_E2E_PORT=${SERVER_PORT}`);
/** `vite preview`, the Node process in front of workerd: on the LAN box it shares workerd's cgroup. */
const viteRssMb = () => rssMb("node", `PIXELSLASH_E2E_PORT=${SERVER_PORT}`, "preview");

/**
 * GET / once a second while the burst runs (PS-206): on the CT a burst that pushed the unit past
 * MemoryHigh hung every route. Each probe's time, or -1 when it failed or took over 10 s.
 */
function probeHome(): { stop: () => Promise<number[]> } {
  const times: Promise<number>[] = [];
  // oxlint-disable-next-line no-restricted-globals -- a probe a second is the measurement (how GET / answers under the burst), not a wait on a state
  const timer = setInterval(() => {
    const t = Date.now();
    times.push(
      fetch(`${SERVER}/`, { signal: AbortSignal.timeout(10_000) })
        .then(async (res) => {
          await res.arrayBuffer();
          return res.ok ? Date.now() - t : -1;
        })
        .catch(() => -1),
    );
  }, 1000);
  return {
    stop: () => {
      clearInterval(timer);
      return Promise.all(times);
    },
  };
}

/** Finalise again until the server has measured every shot: what the CLI does after a budget stop. */
async function finaliseUntilMeasured(token: string, id: string, count: number): Promise<number> {
  // Each round measures at least one more shot, so `count` rounds are enough; more is a stuck build.
  const round = async (rounds: number): Promise<number> => {
    if (rounds > count)
      throw new Error(`build ${id} still has unmeasured shots after ${count} finalises`);
    const res = await fetch(`${SERVER}/api/v1/builds/${id}/finalize`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ snapshots: count }),
    });
    const { status, unmeasured }: { status: string; unmeasured?: number } = await res.json();
    if (status !== "errored" || !unmeasured) return rounds;
    return round(rounds + 1);
  };
  return round(1);
}

function block(n: number, at: number): Block {
  return { x: 40 + n * 90, y: at, w: 60, h: 400, rgb: [220, 30 + n * 20, 30] };
}

/** `COUNT` shots cycling through three busy full-page PNGs, so each upload is MBs, as a real page is. */
function shots(blockAt: number) {
  const variants = [0, 1, 2].map((n) => png(WIDTH, HEIGHT, [block(n, blockAt)], n));
  return Array.from({ length: COUNT }, (_, i) => ({
    name: `page-${i}`,
    png: variants[i % variants.length] ?? Buffer.alloc(0),
  }));
}

/** With `PIXELSLASH_RSS_MODEL=1`: give the project the e2e stub's model, so each changed shot is explained. */
const setUpModel = MODEL
  ? async (page: Page, projectId: string) => {
      await open(page, `/projects/${projectId}/settings`);
      const form = page.getByTestId("model-settings");
      await form.getByTestId("model-base-url").fill(`${STUB}/v1`);
      await form.getByTestId("model-name").fill("deepseek-flash");
      await form.getByTestId("model-key").fill("sk-e2e-model");
      await form.getByTestId("model-save").click();
      await expect(form.getByTestId("model-key-set")).toBeVisible();
    }
  : async () => {};

/** With the model: wait until every changed shot of the build is explained. */
const awaitExplained = MODEL
  ? async (page: Page, projectId: string, buildId: string) => {
      await open(page, `/projects/${projectId}/builds/${buildId}`);
      // The explanations took 31 to 43 s at 50 shots (bench/PERF.md, its RSS burst runs), past the
      // helper's 30 s, and grow with the shot count.
      await explained(page, 500_000);
    }
  : async () => {};

test.skip(COUNT === 0, "PS-200 measurement: set PIXELSLASH_RSS_BURST to the shot count");

test(`workerd RSS across a burst of ${COUNT} full-page shots`, async ({ page, provision }) => {
  // Two uploads of COUNT full-page shots, the diff, the explanations and a 10 s settle: at 50 shots
  // the diff alone took 12 to 38 s and the explanations 31 to 43 s (bench/PERF.md, its RSS burst
  // runs on the dev desktop), past the 30 s default at the smallest count it is run with; the
  // count goes to 500.
  test.setTimeout(1_200_000);
  const { token, projectId } = await provision({ org: "Burst Co", project: "burst" });
  await setUpModel(page, projectId);
  const main = shots(200);
  const branch = shots(260);

  const samples: number[] = [];
  const viteSamples: number[] = [];
  const unitSamples: number[] = [];
  const idle = workerdRssMb();
  // 0 means no workerd was found in /proc, not a small number: do not print it as a result.
  expect(idle).toBeGreaterThan(0);
  // oxlint-disable-next-line no-restricted-globals -- sampling RSS every 250 ms is the measurement itself, not a wait on a state
  const sampler = setInterval(() => {
    const workerd = workerdRssMb();
    const vite = viteRssMb();
    samples.push(workerd);
    viteSamples.push(vite);
    unitSamples.push(workerd + vite);
  }, 250);
  const home = probeHome();
  const t0 = Date.now();
  await uploadBuild(token, { branch: "main", commitSha: SHA_MAIN }, main);
  const mainMs = Date.now() - t0;
  const afterMain = workerdRssMb();
  const t1 = Date.now();
  const id = await uploadBuild(
    token,
    { branch: "work", commitSha: SHA_WORK, mergeBaseSha: SHA_MAIN, ancestorShas: [SHA_MAIN] },
    branch,
  );
  // The first finalise was uploadBuild's: this one says whether it stopped at the budget.
  const rounds = await finaliseUntilMeasured(token, id, branch.length);
  const branchMs = Date.now() - t1;
  const t2 = Date.now();
  await awaitExplained(page, projectId, id);
  const explainMs = Date.now() - t2;
  clearInterval(sampler);
  const homeTimes = await home.stop();
  const afterBranch = workerdRssMb();
  // Not a sync: the reported `settled10s` figure is defined as workerd's RSS ten seconds after the
  // burst, so this wall-clock wait is the measurement itself.
  // oxlint-disable-next-line playwright/no-wait-for-timeout -- settled10s is defined as the RSS ten seconds after the burst: the clock is the measurement
  await page.waitForTimeout(10_000);
  const settled = workerdRssMb();
  const peak = Math.max(...samples, afterBranch);
  const vitePeak = Math.max(0, ...viteSamples);
  const unitPeak = Math.max(0, ...unitSamples);
  const homeFailed = homeTimes.filter((ms) => ms < 0).length;
  const homeSlowest = Math.max(0, ...homeTimes);
  const seconds = Math.round((Date.now() - t0) / 1000);
  process.stdout.write(
    `RSS-BURST shots=${COUNT} ${WIDTH}x${HEIGHT} idle=${idle}MB afterMain=${afterMain}MB ` +
      `peak=${peak}MB afterBranch=${afterBranch}MB settled10s=${settled}MB seconds=${seconds} ` +
      `mainUpload=${(mainMs / 1000).toFixed(1)}s branchUpload=${(branchMs / 1000).toFixed(1)}s ` +
      `diffSeconds=${((branchMs - mainMs) / 1000).toFixed(1)} finalises=${rounds} ` +
      `vitePeak=${vitePeak}MB unitPeak=${unitPeak}MB home=${homeTimes.length} probes, ${homeFailed} failed, ` +
      `slowest ${homeSlowest}ms` +
      (MODEL ? ` explainSeconds=${(explainMs / 1000).toFixed(1)}` : "") +
      "\n",
  );
  // GET / answers while the burst runs (PS-206): a stalled Worker fails every probe.
  expect(homeFailed).toBe(0);
});
