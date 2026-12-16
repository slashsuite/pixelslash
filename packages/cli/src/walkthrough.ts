import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type Page } from "playwright";
import { UsageError, diffPngs } from "@slashsuite/pixelslash-engine";
import {
  bindSteps,
  keepNativeRaf,
  settleCapture,
  step,
} from "@slashsuite/pixelslash-engine/playwright";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { readFlagPairs } from "./args.ts";
import type { Io } from "./run.ts";

export const WALKTHROUGH_USAGE =
  "pixelslash walkthrough SPEC --live URL --local URL [--out DIR]\nRun a trusted local script on Main and Branch. DIR must be new.";
type Script = (args: { page: Page; baseURL: string; step: typeof step }) => Promise<void>;
type Checkpoint = { name: string; seconds: number; png: string };
const viewport = { width: 1280, height: 720 };

async function record(browser: Browser, script: Script, baseURL: string, dir: string) {
  const raw = join(dir, "raw");
  const context = await browser.newContext({
    baseURL,
    viewport,
    recordVideo: { dir: raw, size: viewport },
  });
  const steps: Checkpoint[] = [];
  try {
    await context.addInitScript(keepNativeRaf);
    const page = await context.newPage();
    const start = performance.now();
    const video = page.video();
    if (!video) throw new Error("No recording available");
    let pending: string | undefined;
    bindSteps(page, async (name) => {
      if (typeof name !== "string" || !name.trim()) throw new Error("Step names must be nonempty");
      if (pending === name || steps.some((s) => s.name === name))
        throw new Error(`Duplicate step: ${name}`);
      if (pending) throw new Error(`Await step ${pending} before starting ${name}`);
      pending = name;
      await settleCapture(page);
      const seconds = (performance.now() - start) / 1000;
      const png = `${steps.length + 1}.png`;
      await page.screenshot({ path: join(dir, png), animations: "disabled", caret: "hide" });
      steps.push({ name, seconds, png });
      pending = undefined;
    });
    await script({ page, baseURL, step });
    if (pending) throw new Error(`Unfinished step: ${pending}`);
    await context.close();
    await video.saveAs(join(dir, "video.webm"));
    await rm(raw, { recursive: true });
    await writeFile(
      join(dir, "manifest.json"),
      JSON.stringify({ video: "video.webm", steps }, null, 2),
    );
    return steps;
  } finally {
    await context.close();
  }
}

function escapeLabel(name: string) {
  return name.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function pair(main: Checkpoint[], branch: Checkpoint[]) {
  if (!main.length && !branch.length) throw new Error("No steps recorded");
  const pairs = main.map((a, i) => {
    const b = branch[i];
    if (a.name !== b?.name)
      throw new Error(
        `Missing or out-of-order step on Branch at ${i + 1}: expected ${a.name}, got ${b?.name ?? "(none)"}`,
      );
    return { a, b };
  });
  const extra = branch[main.length];
  if (extra) throw new Error(`Missing step on Main: ${extra.name}`);
  return pairs;
}

async function report(out: string, pairs: ReturnType<typeof pair>) {
  const rows: string[] = [];
  await inOrder(pairs, async ({ a, b }) => {
    const left = "main/" + a.png;
    const right = "branch/" + b.png;
    const diff = diffPngs(await readFile(join(out, left)), await readFile(join(out, right)));
    const overlay = "diff-" + a.png;
    if (diff.overlay) await writeFile(join(out, overlay), diff.overlay);
    const sizes =
      diff.mainWidth === diff.branchWidth && diff.mainHeight === diff.branchHeight
        ? ""
        : ` (overlap only: ${diff.mainWidth}x${diff.mainHeight} / ${diff.branchWidth}x${diff.branchHeight})`;
    rows.push(`<tr><td><button data-main="${a.seconds}" data-branch="${b.seconds}">${escapeLabel(a.name)}</button></td>
    <td>${diff.changed ? "Changed" : "Unchanged"}${sizes}</td><td><a href="${left}">Main</a> · <a href="${right}">Branch</a> ${diff.overlay ? `· <a href="${overlay}">Diff</a>` : ""}</td></tr>`);
    return true;
  });
  await writeFile(
    join(out, "report.html"),
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Walkthrough | PixelSlash</title>
<style>body{font:16px system-ui;margin:4vw;color:#192537;background:#f7f8fb}section{display:grid;grid-template-columns:1fr 1fr;gap:2vw}video{width:100%;display:block;margin-top:8px;background:black}table{width:100%;border-collapse:collapse;background:white}th,td{text-align:left;padding:12px;border-bottom:1px solid #dce1e9}button,a{font:inherit;color:#173fb7}button{cursor:pointer;background:none;border:0;padding:0;text-align:left;overflow-wrap:anywhere}tr:has([aria-pressed=true]){background:#e3edff}</style>
<h1>Walkthrough</h1><section><strong>Main<video controls src="main/video.webm"></video></strong><strong>Branch<video controls src="branch/video.webm"></video></strong></section>
<p>Select a step to pause both videos at its checkpoint. Only PNGs are compared. Review motion by eye.</p>
<table><thead><tr><th>Step</th><th>Checkpoint</th><th>Images</th></tr></thead><tbody>${rows.join("")}</tbody></table>
<script>
const [main,branch]=document.querySelectorAll("video");
const buttons=document.querySelectorAll("button");
function seek(video,time){video.pause();video.currentTime=Number(time)}
for(const button of buttons) button.onclick=()=>{
  for(const item of buttons)item.setAttribute("aria-pressed",String(item===button));
  seek(main,button.dataset.main);
  seek(branch,button.dataset.branch);
};
</script>`,
  );
}

function isScriptModule(value: unknown): value is { default: Script } {
  return (
    typeof value === "object" &&
    value !== null &&
    "default" in value &&
    typeof value.default === "function"
  );
}

function url(value: string | undefined, flag: string) {
  if (!value || !URL.canParse(value) || !["http:", "https:"].includes(new URL(value).protocol))
    throw new UsageError(`need an HTTP(S) URL for --${flag}`);
  return value;
}

export async function runWalkthrough(argv: string[], io: Io): Promise<number> {
  const [spec, ...args] = argv;
  if (!spec || spec.startsWith("--")) throw new UsageError("need a walkthrough script");
  const flags = readFlagPairs(args, ["live", "local", "out"]);
  const live = url(flags.live, "live");
  const local = url(flags.local, "local");
  const out = resolve(flags.out ?? "pixelslash-walkthrough");
  try {
    await mkdir(dirname(out), { recursive: true });
    await mkdir(out);
  } catch (error) {
    throw new UsageError(`Need a fresh output directory: ${String(error)}`);
  }
  let pairs: ReturnType<typeof pair>;
  try {
    const module: unknown = await import(pathToFileURL(resolve(spec)).href);
    if (!isScriptModule(module)) throw new Error("Expected a default walkthrough function");
    const script = module.default;
    const browser = await chromium.launch();
    try {
      const main = await record(browser, script, live, join(out, "main"));
      const branch = await record(browser, script, local, join(out, "branch"));
      pairs = pair(main, branch);
    } finally {
      await browser.close();
    }
  } catch (error) {
    await rm(out, { recursive: true, force: true });
    io.stderr.write(`walkthrough: ${String(error)}\n`);
    return 1;
  }
  try {
    await report(out, pairs);
  } catch (error) {
    await rm(out, { recursive: true, force: true });
    throw error;
  }
  io.stdout.write(`report: ${pathToFileURL(join(out, "report.html")).href}\n`);
  return 0;
}
