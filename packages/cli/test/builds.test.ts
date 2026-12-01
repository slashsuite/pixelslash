import { afterAll, describe, expect, test } from "vitest";
import { CLIENT_VERSION, type ProcLike } from "@slashsuite/pixelslash-engine";
import { run } from "../src/run.ts";
import { capture, cleanup, tmp } from "./support.ts";
import { SERVER, USER_TOKEN, build, fakeApi } from "./remote-support.ts";
import { gitRepo, snapshotDir } from "./upload-support.ts";
import { at, isRecord, jsonObject } from "./json-support.ts";

afterAll(cleanup);

const deps = async (api = fakeApi()) => ({
  env: { PIXELSLASH_TOKEN: USER_TOKEN },
  fetch: api.fetch,
  cwd: await tmp(),
});

const proc = (code: number): ProcLike => ({
  stdout: new Response("downloading\n").body,
  stderr: null,
  exited: Promise.resolve(code),
  exitCode: code,
  signalCode: null,
});

describe("pixelslash builds / build", () => {
  test("builds prints a table and passes --branch and --limit through", async () => {
    const api = fakeApi();
    const cap = capture();
    const argv = ["builds", "--server", SERVER, "--branch", "feature", "--limit", "5"];
    expect(await run(argv, cap.io, await deps(api))).toBe(0);
    const query = api.seen.at(-1)?.url.searchParams;
    expect([query?.get("branch"), query?.get("limit")]).toEqual(["feature", "5"]);
    expect(cap.stdout.split("\n")[0]).toMatch(
      /^ID\s+BRANCH\s+COMMIT\s+STATUS\s+TO REVIEW\s+CREATED$/,
    );
    expect(cap.stdout).toMatch(
      /^b2\s+feature\s+4f2c1ab\s+changes\s+1\s+2026-10-22T09:00:00.000Z$/m,
    );
  });

  test("--subproject lists that subproject's builds", async () => {
    const org = { id: "o", name: "Acme" };
    const api = fakeApi({
      projects: [
        { id: "p1", name: "uislash", org, parent_project_id: null },
        { id: "p2", name: "button", org, parent_project_id: "p1" },
        { id: "p3", name: "button", org, parent_project_id: "p9" },
      ],
    });
    api.replies["/api/v1/projects/p2/builds"] = {
      api_version: 1,
      builds: [build("b7", "main")],
      next_cursor: null,
    };
    const cap = capture();
    const argv = ["builds", "--server", SERVER, "--project", "uislash", "--subproject", "button"];
    expect(await run(argv, cap.io, await deps(api))).toBe(0);
    expect(api.seen.at(-1)?.url.pathname).toBe("/api/v1/projects/p2/builds");
    expect(cap.stdout).toMatch(/^b7\s+main\s+4f2c1ab\s+changes\s+1\s/m);

    const json = capture();
    expect(await run([...argv, "--json"], json.io, await deps(api))).toBe(0);
    expect(at(JSON.parse(json.stdout), "builds", 0, "id")).toBe("b7");

    // One the project does not have is a usage error that says how to make it.
    const missing = capture();
    const none = ["builds", "--server", SERVER, "--project", "uislash", "--subproject", "card"];
    expect(await run(none, missing.io, await deps(api))).toBe(2);
    expect(missing.stderr).toContain(
      'uislash has no subproject "card" (or the token cannot see it): create it with `pixelslash project create card --parent uislash`',
    );
    expect(missing.stderr).toContain("  button (Acme) p2");
  });

  test("--json prints the API's reply unchanged", async () => {
    const api = fakeApi();
    const cap = capture();
    expect(await run(["builds", "--server", SERVER, "--json"], cap.io, await deps(api))).toBe(0);
    expect(cap.stdout).toBe(`${JSON.stringify(api.replies["/api/v1/projects/p1/builds"])}\n`);
  });

  test("a bad --limit is a usage error", async () => {
    const code = await run(
      ["builds", "--server", SERVER, "--limit", "0"],
      capture().io,
      await deps(),
    );
    expect(code).toBe(2);
  });

  test("build latest reads the newest build, then that build", async () => {
    const api = fakeApi();
    const cap = capture();
    expect(
      await run(["build", "latest", "--server", SERVER, "--json"], cap.io, await deps(api)),
    ).toBe(0);
    expect(api.seen.map((s) => `${s.url.pathname}${s.url.search}`)).toEqual([
      "/api/v1/projects",
      "/api/v1/projects/p1/builds?limit=1",
      "/api/v1/builds/b2",
    ]);
    expect(cap.stdout).toBe(`${JSON.stringify(api.replies["/api/v1/builds/b2"])}\n`);
  });

  test("build ID prints the build and its snapshots", async () => {
    const cap = capture();
    expect(await run(["build", "b2", "--server", SERVER], cap.io, await deps())).toBe(0);
    expect(cap.stdout).toContain("build b2  changes");
    expect(cap.stdout).toContain("feature @ 4f2c1ab  PR #42");
    expect(cap.stdout).toMatch(/^home\s+1280x720\s+light\s+changed\s+pending$/m);
  });

  test("a build with no twins section prints nothing about twins", async () => {
    const cap = capture();
    expect(await run(["build", "b2", "--server", SERVER], cap.io, await deps())).toBe(0);
    expect(cap.stdout).not.toMatch(/twin/);
  });

  test("a build with twins prints a line per unlinked shot and a linked count", async () => {
    const api = fakeApi();
    const twins = {
      twin_project: null,
      linked: [{ name: "Button/primary", theme: "dark", platform: "web", missing: [] }],
      unlinked: [
        { name: "Button/loading", theme: "dark", platform: "android", missing: ["web"] },
        { name: "Card", theme: "light", platform: "ios", missing: ["web", "android"] },
      ],
    };
    const before = jsonObject(JSON.stringify(api.replies["/api/v1/builds/b2"]));
    const sent = before["build"];
    api.replies["/api/v1/builds/b2"] = {
      ...before,
      build: { ...(isRecord(sent) ? sent : {}), twins },
    };
    const cap = capture();
    expect(await run(["build", "b2", "--server", SERVER], cap.io, await deps(api))).toBe(0);
    expect(cap.stdout).toContain("Button/loading dark has no web twin\n");
    expect(cap.stdout).toContain("Card light has no web or android twin\n");
    expect(cap.stdout).toContain("twins: 1 linked\n");
    // --json is the reply as sent, twins and all.
    const json = capture();
    expect(await run(["build", "b2", "--json", "--server", SERVER], json.io, await deps(api))).toBe(
      0,
    );
    expect(at(JSON.parse(json.stdout), "build", "twins", "unlinked")).toHaveLength(2);
  });

  test("an id the token cannot reach exits 3", async () => {
    const cap = capture();
    expect(await run(["build", "nope", "--server", SERVER], cap.io, await deps())).toBe(3);
    expect(cap.stderr).toContain("404 not_found");
  });
});

describe("upload with a personal token", () => {
  test("names the resolved project when it opens the build", async () => {
    const [cwd, dir, api] = [await gitRepo(), await snapshotDir(), fakeApi()];
    const code = await run(["upload", dir, "--server", SERVER], capture().io, {
      env: { PIXELSLASH_TOKEN: USER_TOKEN },
      fetch: api.fetch,
      cwd,
    });
    expect(code).toBe(0);
    const open = api.seen.find((s) => s.method === "POST" && s.url.pathname === "/api/v1/builds");
    expect(JSON.parse(open?.body ?? "{}")).toMatchObject({ projectId: "p1", branch: "feat" });
  });

  test("a refused project lookup is a refused upload: exit 1, not 3", async () => {
    const [cwd, dir] = [await gitRepo(), await snapshotDir()];
    const code = await run(["upload", dir, "--server", SERVER], capture().io, {
      env: { PIXELSLASH_TOKEN: "psu_revoked" },
      fetch: fakeApi().fetch,
      cwd,
    });
    expect(code).toBe(1);
  });
});

describe("--version and install-browser", () => {
  test("--version prints the version the User-Agent sends", async () => {
    const cap = capture();
    expect(await run(["--version"], cap.io)).toBe(0);
    expect(cap.stdout).toBe(`pixelslash ${CLIENT_VERSION}\n`);
  });

  test("install-browser runs Playwright's installer for chromium-headless-shell", async () => {
    const calls: string[][] = [];
    const ok = capture();
    const spawn = (code: number) => (cmd: string[]) => {
      calls.push(cmd);
      return proc(code);
    };
    expect(await run(["install-browser"], ok.io, { spawn: spawn(0) })).toBe(0);
    expect(ok.stdout).toBe("downloading\n");
    expect(calls[0]?.slice(-2)).toEqual(["install", "chromium-headless-shell"]);
    expect(calls[0]?.[1]).toMatch(/playwright[/\\]cli\.js$/);
    const failed = capture();
    expect(await run(["install-browser"], failed.io, { spawn: spawn(1) })).toBe(3);
    expect(failed.stderr).toContain("installing chromium-headless-shell failed");
  });

  test("install-browser names firefox, webkit or all, and refuses anything else", async () => {
    const calls: string[][] = [];
    const spawn = (cmd: string[]) => {
      calls.push(cmd);
      return proc(0);
    };
    expect(await run(["install-browser", "firefox"], capture().io, { spawn })).toBe(0);
    expect(calls[0]?.slice(-2)).toEqual(["install", "firefox"]);
    expect(await run(["install-browser", "all"], capture().io, { spawn })).toBe(0);
    expect(calls[1]?.slice(-4)).toEqual([
      "install",
      "chromium-headless-shell",
      "firefox",
      "webkit",
    ]);
    const bad = capture();
    expect(await run(["install-browser", "edge"], bad.io, { spawn })).toBe(2);
    expect(bad.stderr).toContain("install-browser: unknown browser edge");
    expect(calls).toHaveLength(2);
  });
});
