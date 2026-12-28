import { describe, expect, test } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { parseConfig } from "../src/config.ts";
import { captureSnapshots } from "../src/snapshot.ts";

const path = "/iframe.html?id=ui-button--primary&viewMode=story&globals=theme:catppuccin-mocha";
const story = "ui-button-primary@theme=catppuccin-mocha";
const id = "ui-button--primary";
const index = {
  entries: {
    [id]: {
      type: "story",
      id,
      title: "UI/Button",
      name: "Primary",
      tags: [],
      importPath: "./button.tsx",
    },
  },
};

async function fixture(scenario: string, timeoutMs = 5000) {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/index.json") return Response.json(index);
      if (pathname === "/missing") return new Response("missing", { status: 404 });
      requests.push(req.url);
      if (scenario === "redirect") return Response.redirect(new URL("/missing", req.url).href);
      if (scenario === "temporary" && requests.length === 2)
        return new Response(
          '<body class="sb-show-main" style="background:#1e1e2e"><div id="storybook-root">Primary</div>',
          { headers: { "content-type": "text/html" } },
        );
      return new Response("missing", { status: scenario === "server error" ? 500 : 404 });
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  const target = scenario === "ordinary route" ? "/page" : path;
  const manual = scenario === "handwritten iframe" || scenario === "ordinary route";
  const dir = await mkdtemp(join(tmpdir(), "pixelslash-iframe-"));
  async function capture() {
    try {
      const config = parseConfig({
        ...(manual
          ? { baseUrl: base, routes: [{ path: target }] }
          : { storybook: { url: base, globals: { theme: ["catppuccin-mocha"] } } }),
        variants: [{ name: "desktop", viewport: { width: 200, height: 100 } }],
        stabilise: { timeoutMs },
      });
      const { manifest } = await captureSnapshots(config, dir, {
        env: { PIXELSLASH_IMAGE_VERSION: "test" },
        listFonts: async () => [],
      });
      return PNG.sync.read(
        Buffer.from(await Bun.file(join(dir, manifest.snapshots[0]!.file)).bytes()),
      );
    } finally {
      await server.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  }
  return { capture, requests, url: base + target };
}

describe("iframe navigation", { timeout: 30000 }, () => {
  test("temporary 404 recovers with identical globals and renders the story", async () => {
    const { capture, requests, url } = await fixture("temporary");
    const png = await capture();
    expect(requests).toEqual([url, url]);
    expect(Array.from(png.data.subarray(-4))).toEqual([30, 30, 46, 255]);
  });

  test.each([
    ["permanent", 5000, 3],
    ["short budget", 250, 1],
    ["one retry fits", 900, 2],
  ] as const)("%s reports the missing story", async (_, budget, count) => {
    const { capture, requests, url } = await fixture("permanent", budget);
    await expect(capture()).rejects.toThrow(
      `${url}: HTTP 404 for story ${story}. Static Storybook output may be incomplete or rebuilding`,
    );
    expect(requests).toEqual(Array.from({ length: count }, () => url));
  });

  test.each(["redirect", "server error", "handwritten iframe", "ordinary route"])(
    "%s fails without retry",
    async (scenario) => {
      const { capture, requests, url } = await fixture(scenario);
      await expect(capture()).rejects.toThrow(
        scenario === "server error" ? "HTTP 500" : "HTTP 404",
      );
      expect(requests).toEqual([url]);
    },
  );
});
