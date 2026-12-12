import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { DEPLOY_TIMEOUT, RENDER_UNIT, cleanup, deploy, pack, serve, setup } from "./update-harness";

afterEach(cleanup);

const renderLines = (commands: string[]) =>
  commands.filter((line) => /pixelslash-render|render-browser/.test(line));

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

  test("a renderer that cannot be installed is left out; the release still serves", () => {
    const s = setup();
    writeFileSync(join(s.legacyWeb, ".dev.vars.e2e"), "RENDER_URL=http://127.0.0.1:3100/jobs\n");
    const failing = 'if [[ " $* " == *"render-browser.ts install "* ]]; then exit 1; fi';
    writeFileSync(
      join(s.stubs, "bun"),
      `#!/usr/bin/env bash\necho "bun $* @ $PWD" >>"$STUB_LOG"\n${failing}\n`,
    );
    const { status, stderr, commands } = deploy(s, pack("aaaaaaa", { render: true }));
    expect({ status, stderr }).toMatchObject({ status: 0 });
    expect(stderr).toContain("pixelslash-render was not installed");
    expect(existsSync(join(s.unitDir, RENDER_UNIT))).toBe(false);
    expect(
      commands.some((l) => l.startsWith("systemctl restart pixelslash-stub pixelslash-web")),
    ).toBe(true);
    expect(commands.some((l) => /^systemctl restart .*pixelslash-render /.test(l))).toBe(false);
  });

  test("a release whose Chromium will not launch gets no renderer; the release still serves", () => {
    const s = setup();
    writeFileSync(join(s.legacyWeb, ".dev.vars.e2e"), "RENDER_URL=http://127.0.0.1:3100/jobs\n");
    const failing = 'if [[ " $* " == *"render-browser.ts check "* ]]; then exit 1; fi';
    writeFileSync(
      join(s.stubs, "bun"),
      `#!/usr/bin/env bash\necho "bun $* @ $PWD" >>"$STUB_LOG"\n${failing}\n`,
    );
    const { status, stderr, commands } = deploy(s, pack("aaaaaaa", { render: true }));
    expect({ status, stderr }).toMatchObject({ status: 0 });
    expect(stderr).toContain("pixelslash-render was not installed");
    expect(existsSync(join(s.unitDir, RENDER_UNIT))).toBe(false);
    expect(commands.some((l) => /^systemctl restart .*pixelslash-render /.test(l))).toBe(false);
  });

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
