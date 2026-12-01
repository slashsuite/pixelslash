// Shoots the homepage's demo with the real CLI: page.html (beside this script) as Main, the same page with
// ?branch as Branch. Keeps the two shots and what the run measured, so the homepage quotes a run
// rather than a mock-up. Rerun it after changing page.html: `bun scripts/site-images/hero.ts` from the repo root.
// `--out <dir>` writes into <dir>/public/hero and <dir>/src/content instead (site-images.ts).
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json, measured, outDir, pixelslash, pngSize } from "./cli-run.ts";

const dest = outDir();
const page = await readFile(join(import.meta.dir, "page.html"));
const server = Bun.serve({
  port: 0,
  fetch: () => new Response(page, { headers: { "content-type": "text/html" } }),
});
const out = await mkdtemp(join(tmpdir(), "ps-hero-"));
try {
  const base = `http://localhost:${server.port}/`;
  const manifest = await pixelslash(["--live", base, "--local", `${base}?branch`], out);
  await mkdir(join(dest, "public/hero"), { recursive: true });
  await cp(join(out, "main.png"), join(dest, "public/hero", "main.png"));
  await cp(join(out, "branch.png"), join(dest, "public/hero", "branch.png"));
  const result = measured(await pngSize(join(out, "main.png")), manifest);
  await mkdir(join(dest, "src/content"), { recursive: true });
  await writeFile(join(dest, "src/content/hero.json"), json(result));
  process.stdout.write(`${JSON.stringify(result)}\n`);
} finally {
  await server.stop(true);
  await rm(out, { recursive: true, force: true });
}
