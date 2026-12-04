import { join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { UNSTABLE_EXIT } from "../src/flake.ts";
import { run } from "../src/run.ts";
import { capture, cleanup, servePaths, tmp } from "./support.ts";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";

const aNumber: unknown = expect.any(Number);

afterAll(cleanup);

/** `pixelslash flakes` and `pixelslash flake ID` (ob 1725), against a stubbed server. */

const SERVER = "https://ps.example";
const env = { PIXELSLASH_TOKEN: "psu_t" };

const flake = (id: string, name: string, status = "open") => ({
  id,
  name,
  platform: "web",
  browser: "chromium",
  viewport: "400x300",
  theme: "light",
  status,
  note: null,
  evidence: [{ build_id: "b1" }, { build_id: "b2" }],
  updated_at: "2026-10-22T09:00:00.000Z",
});

type Seen = { method: string; path: string; body: string };

function server() {
  const seen: Seen[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const body = typeof init?.body === "string" ? init.body : "";
    seen.push({ method: init?.method ?? "GET", path, body });
    if (path === "/api/v1/me")
      return Response.json({ kind: "user", user: { id: "u1", login: "ada" } });
    if (path === "/api/v1/projects")
      return Response.json({
        projects: [{ id: "p1", name: "web", org: { id: "o1", name: "Acme" } }],
        next_cursor: null,
      });
    if (path === "/api/v1/projects/p1/flakes")
      return Response.json({
        flakes: [flake("f1", "random"), flake("f2", "index"), flake("f3", "old", "resolved")],
        next_cursor: null,
      });
    if (path.startsWith("/api/v1/flakes/") && path.endsWith("/resolve"))
      return Response.json({ flake: { ...flake("f2", "index"), status: "resolved" } });
    return Response.json({ error: "not here" }, { status: 404 });
  };
  return { fetch, seen };
}

async function project(stabilise?: Record<string, unknown>) {
  const cwd = await tmp();
  await Bun.write(
    join(cwd, "pixelslash.config.json"),
    JSON.stringify({
      baseUrl: servePaths({ "/": "live.html", "/random": "random.html" }),
      routes: ["/", { path: "/random", name: "random" }],
      variants: [{ name: "small", viewport: { width: 400, height: 300 } }],
      ...(stabilise && { stabilise }),
    }),
  );
  return cwd;
}

/** A stub with uislash (top level), its subproject overview, and a decoy overview under another parent. */
function subServer() {
  const seen: string[] = [];
  const org = { id: "o1", name: "Acme" };
  const fetch = async (url: string) => {
    const path = new URL(url).pathname;
    seen.push(path);
    if (path === "/api/v1/me")
      return Response.json({ kind: "user", user: { id: "u1", login: "ada" } });
    if (path === "/api/v1/projects")
      return Response.json({
        projects: [
          { id: "p1", name: "uislash", org, parent_project_id: null },
          { id: "p2", name: "overview", org, parent_project_id: "p1" },
          { id: "p3", name: "overview", org, parent_project_id: "p9" },
        ],
        next_cursor: null,
      });
    if (path === "/api/v1/projects/p2/flakes")
      return Response.json({ flakes: [flake("f9", "index")], next_cursor: null });
    if (path.endsWith("/flakes")) return Response.json({ flakes: [], next_cursor: null });
    return Response.json({ error: "not here" }, { status: 404 });
  };
  return { fetch, seen };
}

const SUB = ["--server", SERVER, "--project", "uislash", "--subproject", "overview"];

describe("a subproject's flakes", () => {
  test("flakes --subproject lists the subproject's flakes", async () => {
    const [cwd, api, cap] = [await tmp(), subServer(), capture()];
    expect(await run(["flakes", ...SUB], cap.io, { fetch: api.fetch, cwd, env })).toBe(0);
    expect(cap.stdout).toContain("f9  index");
    expect(api.seen).toContain("/api/v1/projects/p2/flakes");
  });

  test("flake ID --subproject reads the subproject's flake", async () => {
    const [cwd, api, cap] = [await project(), subServer(), capture()];
    const code = await run(["flake", "f9", ...SUB, "--runs", "2"], cap.io, {
      fetch: api.fetch,
      cwd,
      env,
    });
    expect(cap.stderr).not.toContain("no flake f9");
    expect(code).toBe(0);
    expect(api.seen).toContain("/api/v1/projects/p2/flakes");
  }, 60_000);

  test("a missing subproject, and --project naming a subproject, are usage errors", async () => {
    const cwd = await tmp();
    const missing = capture();
    const args = ["flakes", "--server", SERVER, "--project", "uislash", "--subproject", "card"];
    expect(await run(args, missing.io, { fetch: subServer().fetch, cwd, env })).toBe(2);
    expect(missing.stderr).toContain('uislash has no subproject "card"');
    const named = capture();
    const asProject = ["flakes", "--server", SERVER, "--project", "p2"];
    expect(await run(asProject, named.io, { fetch: subServer().fetch, cwd, env })).toBe(2);
    expect(named.stderr).toContain("name it with --project uislash --subproject overview");
  });

  test("--project naming a subproject by its name is a usage error naming --subproject", async () => {
    const [cwd, api, cap] = [await tmp(), subServer(), capture()];
    const argv = ["flakes", "--server", SERVER, "--project", "overview"];
    expect(await run(argv, cap.io, { fetch: api.fetch, cwd, env })).toBe(2);
    expect(cap.stderr).toContain(
      '"overview" is a subproject: --project names a top-level project; name it with --project uislash --subproject overview',
    );
    expect(api.seen.some((p) => p.endsWith("/flakes"))).toBe(false);
  });

  test("the config's upload.subproject is not a fallback: without --subproject, the top-level project's flakes", async () => {
    const [cwd, api, cap] = [await tmp(), subServer(), capture()];
    await Bun.write(
      join(cwd, "pixelslash.config.json"),
      JSON.stringify({
        baseUrl: "http://127.0.0.1:9",
        routes: ["/"],
        upload: { project: "uislash", subproject: "overview" },
      }),
    );
    expect(await run(["flakes", "--server", SERVER], cap.io, { fetch: api.fetch, cwd, env })).toBe(
      0,
    );
    expect(api.seen).toContain("/api/v1/projects/p1/flakes");
    expect(api.seen).not.toContain("/api/v1/projects/p2/flakes");
    expect(cap.stdout).toContain("no open flakes in uislash");
  });
});

const flakeArgs = (id: string, ...more: string[]) => ["flake", id, "--server", SERVER, ...more];

describe("pixelslash flakes", () => {
  test("lists the open flakes", async () => {
    const [cwd, api] = [await tmp(), server()];
    const open = capture();
    expect(await run(["flakes", "--server", SERVER], open.io, { fetch: api.fetch, cwd, env })).toBe(
      0,
    );
    expect(open.stdout).toContain("f1  random (chromium 400x300 light)  2 builds");
    expect(open.stdout).not.toContain("f3");
    expect(api.seen.every((s) => s.method === "GET")).toBe(true);
  });
});

describe("pixelslash flake", () => {
  test("a random-position element: 5 runs, unstable, with the region and a report; --resolve does not resolve", async () => {
    const [cwd, api, cap] = [await project(), server(), capture()];
    const code = await run(flakeArgs("f1", "--resolve"), cap.io, { fetch: api.fetch, cwd, env });
    expect(code).toBe(UNSTABLE_EXIT);
    expect(cap.stdout).toContain("capturing it 5 times");
    expect(cap.stdout).toMatch(/unstable: [1-4] of 4 runs differed from run 1/);
    expect(cap.stdout).toMatch(/real change: \d+x\d+ at \d+,\d+/);
    expect(cap.stdout).toContain('Last resort: set `flaky: "skip"` on random');
    const out = join(cwd, "pixelslash-flake");
    expect(await Bun.file(join(out, "runs", "run5.png")).exists()).toBe(true);
    const html = await Bun.file(join(out, "report.html")).text();
    expect(html).toContain("unstable:");
    expect(html).toContain("Nothing was uploaded");
    expect(cap.stdout).toContain("not resolved");
    expect(api.seen.every((s) => s.method === "GET")).toBe(true);
  }, 60_000);

  test("a stable page reports stable and exits 0; --resolve then marks it resolved", async () => {
    const [cwd, api, cap] = [await project(), server(), capture()];
    const code = await run(
      flakeArgs("f2", "--runs", "3", "--resolve", "--note", "fonts pinned"),
      cap.io,
      { fetch: api.fetch, cwd, env },
    );
    expect(code).toBe(0);
    expect(cap.stdout).toContain("stable: all 3 runs rendered the same");
    expect(cap.stdout).toContain("resolved f2");
    const post = api.seen.find((s) => s.method === "POST");
    expect(post?.path).toBe("/api/v1/flakes/f2/resolve");
    expect(JSON.parse(post?.body ?? "")).toEqual({ note: "fonts pinned" });
  }, 60_000);

  test("every run image is on disk when the command returns", async () => {
    const [cwd, api, cap] = [await project(), server(), capture()];
    const out = join(cwd, "pixelslash-flake");
    // Each run image lands a little after its write is called, so only an awaited write is there
    // by the time the command returns.
    const write = Bun.write;
    const slow = vi.spyOn(Bun, "write").mockImplementation(async (...args) => {
      const [to] = args;
      if (typeof to === "string" && to.includes(join("runs", "run"))) await Bun.sleep(200);
      return write.apply(Bun, args);
    });
    try {
      const code = await run(flakeArgs("f2", "--runs", "2"), cap.io, {
        fetch: api.fetch,
        cwd,
        env,
      });
      expect(code).toBe(0);
      expect(slow).toHaveBeenCalled();
      expect(await Bun.file(join(out, "runs", "run1.png")).exists()).toBe(true);
      expect(await Bun.file(join(out, "runs", "run2.png")).exists()).toBe(true);
    } finally {
      slow.mockRestore();
    }
  }, 60_000);

  test("--write writes only the change the user picks, and nothing on an empty answer", async () => {
    const cwd = await project({ animations: false });
    const path = join(cwd, "pixelslash.config.json");
    const before = await Bun.file(path).text();
    const asked: string[] = [];
    const none = capture();
    const ask = (answer: string) => async (q: string) => {
      asked.push(q);
      return answer;
    };
    const deps = { fetch: server().fetch, cwd, env };
    expect(
      await run(flakeArgs("f1", "--runs", "3", "--write"), none.io, { ...deps, ask: ask("") }),
    ).toBe(UNSTABLE_EXIT);
    expect(none.stdout).toContain("nothing written");
    expect(await Bun.file(path).text()).toBe(before);

    const one = capture();
    await run(flakeArgs("f1", "--runs", "3", "--write"), one.io, { ...deps, ask: ask("1") });
    expect(asked[1]).toContain("Write which change");
    const config: unknown = JSON.parse(await Bun.file(path).text());
    expect(config).toMatchObject({ stabilise: { animations: true } });
    expect(one.stdout).toContain("wrote stabilise.animations = true");
  }, 60_000);

  test("--write adds the ignore area to the route's variant", async () => {
    const cwd = await project();
    const path = join(cwd, "pixelslash.config.json");
    const cap = capture();
    // 1 is the ignore area (stabilise is all on), 2 is flaky: "skip".
    await run(flakeArgs("f1", "--runs", "3", "--write"), cap.io, {
      fetch: server().fetch,
      cwd,
      env,
      ask: async () => "1",
    });
    const config: unknown = JSON.parse(await Bun.file(path).text());
    expect(config).toMatchObject({
      routes: [
        "/",
        {
          path: "/random",
          variants: { small: { ignore: [{ x: aNumber, width: aNumber }] } },
        },
      ],
    });
  }, 60_000);

  test("usage errors exit 2", async () => {
    const [cwd, api] = [await project(), server()];
    const cases = [
      ["flake"],
      flakeArgs("f1", "--runs", "1"),
      flakeArgs("f1", "--note", "x"),
      flakeArgs("f1", "--resolve", "--note", "x".repeat(201)),
      flakeArgs("f1", "--bogus", "1"),
    ];
    await inOrder(cases, async (argv) => {
      const cap = capture();
      expect(await run(argv, cap.io, { fetch: api.fetch, cwd, env })).toBe(2);
      return true;
    });
  }, 60_000);
});
