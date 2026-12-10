import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

/**
 * ob 1876. On the CT, workerd closes the connection a moment after it answers a long finalize, and
 * the CLI's next finalize, sent at once, was dispatched on the socket miniflare's undici pool had
 * kept: `read ECONNRESET`, which the Cloudflare plugin turned into a 500 `fetch failed`. The
 * repro script stands in for workerd with a server that cuts off a second request on the same socket
 * (a clock for the close would race a loaded host) and sends through the `Pool` miniflare loads,
 * with `reset: false` as miniflare sets it. The hold is 200 ms, not 25 s: the
 * length is not what fails, the socket kept after it is.
 */
async function runRepro(file: string, arg: string): Promise<unknown> {
  const script = resolve(import.meta.dirname, file);
  // `bun --bun vitest` puts a `node` that is Bun first on PATH; the self-host runs the real one
  const path = (process.env.PATH ?? "")
    .split(":")
    .filter((dir) => !/\/bun-node-/.test(dir))
    .join(":");
  const { stdout } = await promisify(execFile)("node", [script, arg], {
    env: { ...process.env, PATH: path },
    timeout: 30_000,
  });
  return JSON.parse(stdout);
}

const finalizeTwice = (mode: "plain" | "fresh") => runRepro("fresh-connection.repro.mts", mode);

describe("freshConnectionPerRequest", () => {
  it("without it, the next finalize rides the socket workerd closes and fails", async () => {
    expect(await finalizeTwice("plain")).not.toEqual([200, 200]);
  });

  it("with the plugin's preview hook, both finalizes answer their real status", async () => {
    expect(await finalizeTwice("fresh")).toEqual([200, 200]);
  });

  // workerd ends a `Connection: close` socket while a slow reader (the browser, a large asset chunk)
  // still has the body to pull. undici 7.26.0 to 7.30.3 then threw `assert(!this.paused)` from the
  // socket's end handler, uncaught: `vite preview` died mid-page and the page never hydrated
  // (GHSA-h5rf-4xrf-76mc, fixed in 7.30.4). The root `overrides` holds undici at 7.30.5, the latest
  // 7.x, until miniflare depends on a fixed one.
  it("survives workerd closing the socket before the body is read", async () => {
    expect(await runRepro("paused-close.repro.mts", "")).toEqual([200, 70_000]);
  });
});
