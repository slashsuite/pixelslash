import { describe, expect, test } from "vitest";
import { PNG } from "pngjs";
import { parseConfig } from "../src/config.ts";
import { openCaptureSession } from "../src/snapshot.ts";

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

function fixture(scenario: string, reuse: boolean, timeoutMs = 5000) {
  const requests: string[] = [];
  const stallAt = new Map([
    ["initial timeout", 1],
    ["retry timeout", 2],
  ]).get(scenario);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/index.json") return Response.json(index);
      if (pathname === "/missing") return new Response("missing", { status: 404 });
      requests.push(req.url);
      if (requests.length === stallAt) await Bun.sleep(1500);
      if (scenario === "redirect") return Response.redirect(new URL("/missing", req.url).href);
      if ((scenario === "temporary" || scenario === "initial timeout") && requests.length === 2)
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
  async function capture() {
    try {
      const config = parseConfig({
        ...(manual
          ? { baseUrl: base, routes: [{ path: target }] }
          : { storybook: { url: base, globals: { theme: ["catppuccin-mocha"] } } }),
        variants: [{ name: "desktop", viewport: { width: 200, height: 100 } }],
        stabilise: { timeoutMs },
      });
      const session = await openCaptureSession(config, {
        env: { PIXELSLASH_IMAGE_VERSION: "test" },
        listFonts: async () => [],
      });
      try {
        return await session.shoot(session.routes[0]!, config.variants[0]!, { reuse });
      } finally {
        await session.close();
      }
    } finally {
      await server.stop(true);
    }
  }
  return { capture, requests, url: base + target };
}

describe.each(["fresh", "pooled"])("%s iframe navigation", { timeout: 30000 }, (mode) => {
  const reuse = mode === "pooled";
  test("temporary 404 recovers with identical globals and renders the story", async () => {
    const { capture, requests, url } = fixture("temporary", reuse);
    const shot = await capture();
    const png = PNG.sync.read(shot.png);
    expect(shot.steps?.navigateMs).toBeGreaterThanOrEqual(249);
    expect(requests).toEqual([url, url]);
    expect(Array.from(png.data.subarray(-4))).toEqual([30, 30, 46, 255]);
  });

  test.each([
    ["permanent", 5000, 3],
    ["short budget", 250, 1],
    ["one retry fits", 900, 2],
  ] as const)("%s reports the missing story", async (_, budget, count) => {
    const { capture, requests, url } = fixture("permanent", reuse, budget);
    await expect(capture()).rejects.toThrow(
      `${url}: HTTP 404 for story ${story}. Static Storybook output may be incomplete or rebuilding`,
    );
    expect(requests).toEqual(Array.from({ length: count }, () => url));
  });

  test.each(["redirect", "server error"])("%s fails without retry", async (scenario) => {
    const { capture, requests, url } = fixture(scenario, reuse);
    await expect(capture()).rejects.toThrow(scenario === "server error" ? "HTTP 500" : "HTTP 404");
    expect(requests).toEqual([url]);
  });
});

test.each(["handwritten iframe", "ordinary route"])("%s fails without retry", async (scenario) => {
  const { capture, requests, url } = fixture(scenario, false);
  await expect(capture()).rejects.toThrow("HTTP 404");
  expect(requests).toEqual([url]);
});

test("pooled retry timeout ends the original 404 budget", async () => {
  const { capture, requests, url } = fixture("retry timeout", true, 900);
  await expect(capture()).rejects.toThrow(
    `${url}: HTTP 404 for story ${story}. The iframe retry timed out.`,
  );
  expect(requests).toEqual([url, url]);
});

test("pooled initial timeout still falls back to a fresh page", async () => {
  const { capture, requests, url } = fixture("initial timeout", true, 900);
  const shot = await capture();
  expect(requests).toEqual([url, url]);
  expect(Array.from(PNG.sync.read(shot.png).data.subarray(-4))).toEqual([30, 30, 46, 255]);
});
