import {
  chmodSync,
  existsSync,
  linkSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { DEPLOY_TIMEOUT, RENDER_UNIT, cleanup, deploy, pack, serve, setup } from "./update-harness";

afterEach(cleanup);

const renderLines = (commands: string[]) =>
  commands.filter((line) => /pixelslash-render|render-browser/.test(line));

function breakRuntime(rel: string, kind: string, secret: string) {
  const paths: Record<string, string> = {
    unit: "apps/web/deploy/ssh/" + RENDER_UNIT,
    directory: "packages/engine/src",
    workspace: "apps/web/node_modules/@slashsuite/pixelslash-engine",
    package: "packages/engine/node_modules/playwright",
  };
  const target = join(rel, paths[kind] ?? "apps/web/deploy/ssh/render-worker.ts");
  rmSync(target, { recursive: true, force: true });
  if (kind === "hardlink") linkSync(secret, target);
  else if (kind !== "missing" && kind !== "unit")
    symlinkSync(kind === "symlink" ? secret : join(secret, ".."), target);
}

describe("update.sh and the bundle renderer", { timeout: DEPLOY_TIMEOUT }, () => {
  test("a CT whose secrets name a renderer gets its Chromium and its unit, started after the web app", () => {
    const s = setup();
    writeFileSync(
      join(s.legacyWeb, ".dev.vars.e2e"),
      "IMAGE_SIGNING_SECRET=ct-secret\nRENDER_URL=http://127.0.0.1:3100/jobs\n",
    );
    const { status, stderr, commands } = deploy(s, pack("aaaaaaa", { render: true }));
    expect({ status, stderr }).toMatchObject({ status: 0 });
    expect(existsSync(join(s.unitDir, RENDER_UNIT))).toBe(true);
    const lines = renderLines(commands);
    expect(lines[0]).toMatch(/^bun deploy\/ssh\/render-browser\.ts install @ .*\/apps\/web$/);
    expect(commands.some((l) => l.startsWith("bunx playwright"))).toBe(false);
    expect(lines.slice(1).map((l) => l.replace(/ @ .*/, ""))).toEqual([
      `chown -R pixelslash-render:pixelslash-render ${join(s.home, "..", "render-home")}`,
      "bun deploy/ssh/render-browser.ts check",
      "systemctl enable --quiet pixelslash-render",
      "systemctl restart --no-block pixelslash-render",
    ]);
    const web = commands.findIndex((l) => l.startsWith("systemctl restart pixelslash-stub"));
    const render = commands.findIndex((l) =>
      l.startsWith("systemctl restart --no-block pixelslash-render"),
    );
    expect(web).toBeGreaterThan(-1);
    expect(render).toBeGreaterThan(web);
  });

  test.each(["deploy/ssh/render-browser.ts install", "-", "deploy/ssh/render-browser.ts check"])(
    "a failure of %s leaves the web serving without a renderer",
    (command) => {
      const s = setup();
      writeFileSync(join(s.legacyWeb, ".dev.vars.e2e"), "RENDER_URL=loopback\n");
      writeFileSync(join(s.stubs, "../fail"), command);
      const { status, stderr, commands } = deploy(s, pack("aaaaaaa", { render: true }));
      expect(status).toBe(0);
      expect(stderr).toContain("pixelslash-render was not installed");
      expect(commands.some((l) => l.startsWith("bun " + command + " @"))).toBe(true);
      expect(existsSync(join(s.unitDir, RENDER_UNIT))).toBe(false);
      expect(
        commands.some((l) => l.startsWith("systemctl restart pixelslash-stub pixelslash-web")),
      ).toBe(true);
      expect(
        commands.some((l) => l.startsWith("systemctl restart --no-block pixelslash-render")),
      ).toBe(false);
    },
  );

  test("reuse repairs a private runtime and leaves a private sibling alone", () => {
    const s = setup();
    serve(s, "aaaaaaa", { render: true });
    const src = join(s.releases, "aaaaaaa/packages/engine/src");
    const code = join(src, "capture.ts");
    const sibling = join(src, "private.ts");
    writeFileSync(sibling, "private", { mode: 0o600 });
    chmodSync(code, 0o600);
    const tarball = pack("aaaaaaa");
    expect(deploy(s, tarball).status).toBe(0);
    expect(statSync(code).mode & 7).toBe(0);
    writeFileSync(join(s.legacyWeb, ".dev.vars.e2e"), "RENDER_URL=loopback\n");
    const result = deploy(s, tarball);
    expect(result).toMatchObject({ status: 0 });
    expect(statSync(code).mode & 7).toBe(4);
    expect(statSync(sibling).mode & 7).toBe(0);
    expect(existsSync(join(s.unitDir, RENDER_UNIT))).toBe(true);
  });

  test.each(["missing", "unit", "symlink", "hardlink", "directory", "workspace", "package"])(
    "a %s runtime path cannot expose private data or start the renderer",
    (kind) => {
      const s = setup();
      serve(s, "aaaaaaa", { render: true });
      writeFileSync(join(s.legacyWeb, ".dev.vars.e2e"), "RENDER_URL=loopback\n");
      const secret = join(s.legacyWeb, "secret");
      writeFileSync(secret, "private", { mode: 0o600 });
      const rel = join(s.releases, "aaaaaaa");
      breakRuntime(rel, kind, secret);
      const result = deploy(s, pack("aaaaaaa"));
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("pixelslash-render was not installed");
      expect(result.commands.some((l) => l.includes("render-browser.ts install"))).toBe(false);
      expect(existsSync(join(s.unitDir, RENDER_UNIT))).toBe(false);
      expect(statSync(secret).mode & 0o777).toBe(0o600);
    },
  );

  test("a successful launch with no renderer process fails the real preflight", () => {
    const s = setup();
    writeFileSync(join(s.legacyWeb, ".dev.vars.e2e"), "RENDER_URL=loopback\n");
    serve(s, "aaaaaaa", { render: true });
    const rel = join(s.releases, "aaaaaaa");
    writeFileSync(join(s.stubs, "../probe"), "");
    writeFileSync(join(rel, "apps/web/deploy/ssh/render-worker.ts"), "export {};");
    writeFileSync(
      join(rel, "packages/engine/src/index.ts"),
      `
      export function launchChromium() {
        return {
          newPage: () => ({goto() {}}),
          newBrowserCDPSession: () => ({send: () => ({processInfo: [{type:"browser",id:process.pid}]})}),
          close() {},
        };
      }
    `,
    );
    const { status, stderr } = deploy(s, pack("aaaaaaa"));
    expect(status).toBe(0);
    expect(stderr).toContain("Missing Chromium processes");
    expect(existsSync(join(s.unitDir, RENDER_UNIT))).toBe(false);
  });

  test.each(["# ", "Environment=RENDER_PORT=3100 \\\n"])(
    "rollback rejects a sandbox opt-in hidden by %j",
    (prefix) => {
      const s = setup();
      writeFileSync(join(s.legacyWeb, ".dev.vars.e2e"), "RENDER_URL=loopback\n");
      serve(s, "aaaaaaa", { render: true });
      const unit = join(s.releases, "aaaaaaa/apps/web/deploy/ssh", RENDER_UNIT);
      const legacy = readFileSync(unit, "utf8").replace(
        "Environment=PIXELSLASH_RENDER_SANDBOX=1",
        prefix + "Environment=PIXELSLASH_RENDER_SANDBOX=1",
      );
      writeFileSync(unit, legacy);
      const { status, stderr, commands } = deploy(
        s,
        pack("bbbbbbb", { broken: true, render: true }),
      );
      expect(status).toBe(1);
      expect(stderr).toContain("renderer unit lacks the sandbox opt-in");
      expect(commands.some((l) => l.includes("disable --now --quiet pixelslash-render"))).toBe(
        true,
      );
      expect(existsSync(join(s.unitDir, RENDER_UNIT))).toBe(false);
      expect(readFileSync(unit, "utf8")).toBe(legacy);
    },
  );

  test("a rollback brings the web app back before it reinstalls the renderer", () => {
    const s = setup();
    writeFileSync(join(s.legacyWeb, ".dev.vars.e2e"), "RENDER_URL=http://127.0.0.1:3100/jobs\n");
    serve(s, "aaaaaaa", { render: true });
    const { status, commands } = deploy(s, pack("bbbbbbb", { broken: true, render: true }));
    expect(status).toBe(1);
    const at = (re: RegExp) => commands.findLastIndex((l) => re.test(l));
    const web = at(/^systemctl restart pixelslash-stub pixelslash-web /);
    expect(web).toBeGreaterThan(-1);
    expect(at(/^bun deploy\/ssh\/render-browser\.ts install /)).toBeGreaterThan(web);
    expect(at(/^systemctl restart --no-block pixelslash-render /)).toBeGreaterThan(web);
    expect(existsSync(join(s.unitDir, RENDER_UNIT))).toBe(true);
  });

  test("a renderer whose unit will not start is reported; the deploy still ends serving", () => {
    const s = setup();
    writeFileSync(join(s.legacyWeb, ".dev.vars.e2e"), "RENDER_URL=http://127.0.0.1:3100/jobs\n");
    writeFileSync(
      join(s.stubs, "systemctl"),
      '#!/usr/bin/env bash\necho "systemctl $* @ $PWD" >>"$STUB_LOG"\n[[ " $* " != *" pixelslash-render "* ]]\n',
    );
    const { status, stderr } = deploy(s, pack("aaaaaaa", { render: true }));
    expect({ status, stderr }).toMatchObject({ status: 0 });
    expect(stderr).toContain("pixelslash-render could not be restarted");
    expect(stderr).toContain("release aaaaaaa is serving");
  });

  test("without a RENDER_URL nothing of it is installed, and a unit left from before is retired", () => {
    const s = setup();
    const clean = deploy(s, pack("aaaaaaa", { render: true }));
    expect({ status: clean.status, stderr: clean.stderr }).toMatchObject({ status: 0 });
    expect(renderLines(clean.commands)).toEqual([]);
    expect(existsSync(join(s.unitDir, RENDER_UNIT))).toBe(false);

    writeFileSync(join(s.unitDir, RENDER_UNIT), "[Unit]\n");
    const retired = deploy(s, pack("bbbbbbb", { render: true }));
    expect({ status: retired.status, stderr: retired.stderr }).toMatchObject({ status: 0 });
    expect(renderLines(retired.commands).map((l) => l.replace(/ @ .*/, ""))).toEqual([
      "systemctl disable --now --quiet pixelslash-render",
    ]);
    expect(existsSync(join(s.unitDir, RENDER_UNIT))).toBe(false);
  });
});
