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

const comparisonScript = `
const players=document.querySelectorAll("video");
const steps=[...document.querySelectorAll("td button")];
const views=[...document.querySelectorAll("input[name=view]")];
let selected=steps[0];
for(const video of players){
  video.onerror=()=>{
    video.hidden=true;
    video.nextElementSibling.hidden=false;
  };
  if(video.error)video.onerror();
}
document.getElementById("play").onclick=()=>{
  for(const video of players)if(!video.error)video.play().catch(()=>{ /* Pause or seek can interrupt play. */ });
};
document.getElementById("pause").onclick=()=>players.forEach(video=>video.pause());
function render(view,seek){
  for(const choice of views){
    choice.checked=choice===view;
    document.getElementById(choice.value).hidden=!choice.checked;
  }
  const number=steps.indexOf(selected)+1;
  if(seek){
    for(const item of steps)item.setAttribute("aria-pressed",String(item===selected));
    const times=[Number(selected.dataset.main),Number(selected.dataset.branch)];
    players.forEach((video,i)=>{
      video.pause();
      if(!video.error)video.currentTime=times[i];
    });
    const result=selected.closest("tr").cells[1].textContent;
    document.querySelector("[aria-live]").textContent="Step "+number+" of "+steps.length+": "+selected.textContent+". "+result+". Before "+times[0].toFixed(1)+" s, after "+times[1].toFixed(1)+" s.";
  }
  history.replaceState(null,"","#step="+number+"&view="+view.value);
}
function restore(){
  const hash=new URLSearchParams(location.hash.slice(1));
  const step=steps[Number(hash.get("step"))-1];
  if(step)selected=step;
  render(views.find(v=>v.value===hash.get("view"))??views.find(v=>v.checked)??views[0],!!step||!selected.hasAttribute("aria-pressed"));
}
for(const step of steps)step.onclick=()=>{
  selected=step;
  render(views.find(v=>v.checked),true);
};
for(const view of views)view.onchange=()=>render(view,false);
window.onhashchange=restore;
restore();
for(const link of document.links){
  if(link.protocol==="data:"){
    const bytes=Uint8Array.from(atob(link.href.split(",")[1]),c=>c.charCodeAt(0));
    link.href=URL.createObjectURL(new Blob([bytes],{type:"image/png"}));
  }
}
`;

async function report(out: string, pairs: ReturnType<typeof pair>, io: Io) {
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
  const views = [
    {
      id: "side",
      label: "Side by side",
      panel: ["main", "branch"]
        .map((side, i) => {
          const label = i === 0 ? "Before: Main" : "After: Branch";
          return `<div><strong>${label}</strong><video aria-label="${label}" controls src="${side}/video.webm"></video>
      <p hidden>${label} unavailable. Could not load ${side}/video.webm.</p></div>`;
        })
        .join(""),
    },
  ];
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Walkthrough | PixelSlash</title>
<style>
body{font:16px/1.5 system-ui;margin:auto;padding:clamp(12px,3vw,40px);max-width:1240px;color:#192537;background:#f7f8fb;overflow-wrap:anywhere}
h1{font-size:1rem;margin:0 auto 0 0}
header,fieldset,nav{display:flex;align-items:center;flex-wrap:wrap;gap:10px}
fieldset{border:none;padding:0;margin:0}legend{float:left;font-weight:600}
section:not([hidden]){display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
video:not([hidden]){width:100%;margin-top:6px;background:black;border-radius:8px;display:block}
table{width:100%;border-collapse:collapse;background:white}
th,td{text-align:left;padding:10px;border-bottom:1px solid #dce1e9}
button,a{font:inherit;color:#173fb7}
button{cursor:pointer;background:white;border:1px solid #bac6dc;border-radius:6px;padding:6px 12px;text-align:left;overflow-wrap:anywhere}
td button{border:none;padding:4px 0;background:none;text-decoration:underline}
tr:has([aria-pressed=true]){background:#e3edff}
[aria-live]{font-weight:600}
footer{font-size:14px;margin-top:16px}
@media(max-width:639px){section:not([hidden]){grid-template-columns:minmax(0,1fr);gap:8px}th,td{padding:6px}header{justify-content:space-between}table{table-layout:fixed}th:nth-child(2){width:34%}}
</style>
<header><h1>Walkthrough</h1>
<fieldset><legend>View</legend>${views.map(({ id, label }, i) => `<label><input type="radio" name="view" value="${id}" ${i === 0 ? "checked" : ""}> ${label}</label>`).join("")}</fieldset>
<nav><button id="play">Play both</button><button id="pause">Pause both</button></nav></header>
<p aria-live="polite"></p>
${views.map(({ id, panel }, i) => `<section id="${id}" ${i ? "hidden" : ""}>${panel}</section>`).join("")}
<p>Select a step to pause both videos at its checkpoint.</p>
<table><thead><tr><th>Step</th><th>Checkpoint</th><th>Images</th></tr></thead><tbody>${rows.join("")}</tbody></table>
<footer>Only PNGs are compared. Review motion by eye.</footer>
<script>${comparisonScript}</script>`;
  await writeFile(join(out, "report.html"), html);
  await writeFile(join(out, "report-standalone.html"), embed(html, out, io));
}

// Stream one asset at a time. Match only generated tags, never text in step names.
async function* embed(html: string, out: string, io: Io) {
  let offset = 0;
  for (const match of html.matchAll(/<(?:video [^>]*src|a href)="([^"]+)"/g)) {
    const path = match[1];
    if (!path) continue;
    const start = match.index + match[0].length - path.length - 1;
    yield html.slice(offset, start);
    const file = Bun.file(join(out, path));
    const video = path.endsWith(".webm");
    if (video && file.size > 50_000_000)
      io.stderr.write(
        `warning: embedding ${path} (${(file.size / 1e6).toFixed(1)} MB) in report-standalone.html\n`,
      );
    yield video ? "data:video/webm;base64," : "data:image/png;base64,";
    // Complete triples keep padding confined to the final chunk.
    for (let i = 0; i < file.size; i += 3 * 1024 * 1024) {
      yield file
        .slice(i, i + 3 * 1024 * 1024)
        .arrayBuffer()
        .then((bytes) => Buffer.from(bytes).toString("base64"));
    }
    offset = start + path.length;
  }
  yield html.slice(offset);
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
    await report(out, pairs, io);
  } catch (error) {
    await rm(out, { recursive: true, force: true });
    throw error;
  }
  io.stdout.write(`report: ${pathToFileURL(join(out, "report.html")).href}\n`);
  io.stdout.write(`standalone: ${pathToFileURL(join(out, "report-standalone.html")).href}\n`);
  return 0;
}
