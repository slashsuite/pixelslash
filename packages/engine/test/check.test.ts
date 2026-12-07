import { PNG } from "pngjs";
import { afterAll, describe, expect, test } from "vitest";
import { checkAgainstServer } from "../src/check.ts";
import { parseConfig } from "../src/config.ts";
import type { CaptureSession } from "../src/snapshot.ts";
import { type Call, fakeServer } from "./fake-server.ts";
import { FP, cleanup, repo, tmp } from "./upload-fixtures.ts";

afterAll(cleanup);

/** `pixelslash check` against a stubbed server (ob 1732): counts, a mismatch, a flaky shot, no writes. */

/** A 16x16 white PNG, with a red block at (x, 4) when `at` is given. */
function png(at?: number, { w, h } = { w: 4, h: 6 }): Buffer {
  const img = new PNG({ width: 16, height: 16 });
  img.data.fill(255);
  if (at !== undefined)
    for (let y = 4; y < 4 + h; y++)
      for (let x = at; x < at + w; x++) img.data.set([220, 30, 30, 255], (y * 16 + x) << 2);
  return PNG.sync.write(img);
}

const PINNED = { ...FP, image: "version:pinned" };
const picked = (id: string, fingerprint: object = FP) => ({
  id,
  image_url: `/images/orgs/o/${id}.png?exp=1&sig=s`,
  fingerprint,
  ignore: [],
});
const IMAGES: Record<string, Buffer> = {
  white: png(),
  red: png(4),
  pinned: png(),
  // The smallest block that is a change; half of it is unchanged against this and against white.
  flake: png(4, { w: 2, h: 2 }),
};

/** The server's pick per route name; anything it is not told about has no baseline. */
const PICKS: Record<string, object> = {
  same: { baseline: picked("white"), carry: null, accepted: null },
  changed: { baseline: picked("white"), carry: null, accepted: null },
  flaky: { baseline: picked("white"), carry: null, accepted: null },
  drift: { baseline: picked("pinned", PINNED), carry: null, accepted: null },
  // An undecided change the shot still matches is kept as its baseline, as finalise does.
  carried: { baseline: picked("red"), carry: "red", accepted: picked("white") },
  // One that matches the accepted image as well is measured against that, and carries nothing.
  back: { baseline: picked("flake"), carry: "flake", accepted: picked("white") },
  // The same shot with the accepted image from another environment keeps the carry.
  apart: { baseline: picked("flake"), carry: "flake", accepted: picked("pinned", PINNED) },
};
const GONE = { name: "gone", platform: "linux", browser: "chromium", viewport: "16x16" };

function server(reportsRemoved = true) {
  return fakeServer((c: Call) => {
    if (c.method === "POST" && c.url.endsWith("/api/v1/baselines")) {
      const keys: unknown = Reflect.get(Object(c.body), "keys");
      if (!Array.isArray(keys)) throw new Error("no keys sent");
      return Response.json({
        api_version: 1,
        diff_location: "ci",
        baselines: keys.map((key: unknown) => ({
          key,
          ...(PICKS[String(Reflect.get(Object(key), "name"))] ?? {
            baseline: null,
            carry: null,
            accepted: null,
          }),
        })),
        ...(reportsRemoved ? { removed: [{ ...GONE, theme: "light" }] } : {}),
      });
    }
    const id = /\/images\/orgs\/o\/(\w+)\.png/.exec(c.url)?.[1];
    const bytes = id ? IMAGES[id] : undefined;
    if (c.method === "GET" && bytes) return new Response(bytes);
    return new Response("not here", { status: 404 });
  });
}

/** A session that shoots fixed PNGs: `flaky` puts its square somewhere new on every capture. */
function session(): CaptureSession {
  const config = parseConfig({
    baseUrl: "http://127.0.0.1:1",
    routes: ["/same", "/changed", "/new", "/flaky", "/drift", "/carried", "/back", "/apart"],
    variants: [{ name: "desktop", viewport: { width: 16, height: 16 } }],
  });
  let flakes = 0;
  const shots: Record<string, () => Buffer> = {
    changed: () => png(4),
    flaky: () => png(2 + 4 * (flakes++ % 3)),
    carried: () => png(4),
    back: () => png(4, { w: 2, h: 1 }),
    apart: () => png(4, { w: 2, h: 1 }),
  };
  return {
    config,
    routes: config.routes,
    fingerprintFor: () => FP,
    browserLaunchMs: 0,
    shoot: async (route) => ({ png: (shots[route.name] ?? png)(), ignore: [], media: [] }),
    flush: () => {},
    close: async () => {},
  };
}

async function check(only?: string[], reportsRemoved = true) {
  const { dir: cwd } = await repo(1, 1);
  const fake = server(reportsRemoved);
  const result = await checkAgainstServer(
    session(),
    {
      out: await tmp(),
      server: "https://ps.example",
      token: "psci_t",
      git: { cwd, baseBranch: "main" },
      only,
      flakeRetries: 2,
    },
    { fetch: fake.fetch, env: {} },
  );
  return { result, calls: fake.calls };
}

const names = (rows: { name: string }[]) => rows.map((r) => r.name);

describe("checkAgainstServer", () => {
  test("counts what changed against the server's pick and writes the compare report", async () => {
    const { result } = await check();
    expect(names(result.changed)).toEqual(["changed", "flaky"]);
    expect(names(result.unchanged)).toEqual(["same", "drift", "carried", "back", "apart"]);
    expect(names(result.added)).toEqual(["new"]);
    expect(names(result.removed)).toEqual(["gone"]);
    expect(result.removedReported).toBe(true);
    const index = await Bun.file(result.indexPath).text();
    expect(index).toContain("PixelSlash check");
    expect(index).toContain("a preview, not a stored result. Nothing was uploaded.");
    const changed = result.shots.find((s) => s.name === "changed");
    expect(changed?.regions.length).toBeGreaterThan(0);
    expect(await Bun.file(changed?.files.report ?? "").exists()).toBe(true);
    expect(await Bun.file(changed?.files.main ?? "").exists()).toBe(true);
  });

  test("a shot back at the accepted image is measured against it, not against the open change", async () => {
    const { result } = await check(["carried", "back", "apart"]);
    const against = async (name: string) =>
      Buffer.from(
        await Bun.file(result.shots.find((s) => s.name === name)?.files.main ?? "").arrayBuffer(),
      );
    expect(await against("carried")).toEqual(IMAGES.red);
    expect(await against("back")).toEqual(IMAGES.white);
    expect(await against("apart")).toEqual(IMAGES.flake);
  });

  test("a reply with no `removed` claims nothing: none are listed and it is not reported", async () => {
    const { result } = await check(undefined, false);
    expect(result.removed).toEqual([]);
    expect(result.removedReported).toBe(false);
  });

  test("only reads the server: one baselines POST and image GETs, no PUT, no build", async () => {
    const { calls } = await check();
    const sent = calls.map((c) => `${c.method} ${new URL(c.url).pathname}`);
    expect(sent[0]).toBe("POST /api/v1/baselines");
    expect(sent.slice(1).every((s) => s.startsWith("GET /images/"))).toBe(true);
    const anArray: unknown = expect.any(Array);
    expect(calls[0]?.body).toMatchObject({ branch: "feat", keys: anArray });
  });

  test("a baseline from another environment is said per shot, and diffed anyway", async () => {
    const { result } = await check();
    expect(result.mismatched.map((r) => [r.name, r.mismatch])).toEqual([["drift", ["image"]]]);
    expect(result.shots.find((s) => s.name === "drift")?.mismatch).toEqual(["image"]);
    expect(await Bun.file(result.indexPath).text()).toContain("drift");
  });

  test("a shot that differs from itself on capture is reported flaky", async () => {
    const { result } = await check();
    expect(result.flaky.map((f) => f.entry.name)).toEqual(["flaky"]);
    expect(result.shots.find((s) => s.name === "flaky")?.flaky).toEqual({ runs: 3, differed: 2 });
    expect(result.shots.find((s) => s.name === "changed")?.flaky).toBeUndefined();
    expect(result.flakeReport).toBeDefined();
    expect(await Bun.file(result.indexPath).text()).toContain("flaky: 2 of 3 captures differed");
  });

  test("--only captures just those routes, and removes nothing else", async () => {
    const { result } = await check(["changed"]);
    expect(result.shots.map((s) => [s.name, s.status])).toEqual([["changed", "changed"]]);
    await expect(check(["nope"])).rejects.toThrow(/--only: no route nope/);
  });
});
