import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import {
  UNITS,
  WATCHDOG_UNITS,
  bunxBody,
  cleanup,
  current,
  deploy,
  pack,
  releaseNames,
  serve,
  setup,
  varsOf,
} from "./update-harness";

const SCRIPT = fileURLToPath(new URL("./update.sh", import.meta.url));

/** `expect.any(String)`, typed as what it is checked against. */
const aString: unknown = expect.any(String);

afterEach(cleanup);

describe("update.sh", () => {
  test("installs a release beside the old checkout and switches to it", () => {
    const s = setup();
    const { status, stderr, commands } = deploy(s, pack("aaaaaaa"));
    const rel = join(s.releases, "aaaaaaa");

    expect({ status, stderr }).toEqual({ status: 0, stderr: aString });
    expect(current(s)).toBe(rel);
    // The state is the old checkout's, linked, and the CT's secrets are copied in, private.
    expect(readlinkSync(join(rel, "apps/web/.wrangler/state"))).toBe(
      join(s.legacyWeb, ".wrangler/state"),
    );
    expect(readFileSync(join(rel, "apps/web/.wrangler/state/v3/builds"), "utf8")).toBe(
      "42 builds\n",
    );
    expect(readFileSync(join(rel, "apps/web/dist/server/.dev.vars"), "utf8")).toContain(
      "ct-secret",
    );
    expect(statSync(join(rel, "apps/web/dist/server/.dev.vars")).mode & 0o777).toBe(0o600);
    expect(readdirSync(s.unitDir).toSorted()).toEqual([...UNITS, ...WATCHDOG_UNITS].toSorted());
    // Root runs it, so it is not the copy in a release, which `pixelslash` owns.
    expect(readFileSync(join(s.unitDir, "pixelslash-watchdog.service"), "utf8")).toContain(
      "ExecStart=/usr/local/sbin/pixelslash-watchdog\n",
    );
    expect(statSync(join(s.unitDir, "../watchdog-bin")).mode & 0o777).toBe(0o755);

    // Install and migrate in the new release, then the server. Nothing builds.
    const at = (prefix: string) => commands.findIndex((line) => line.startsWith(prefix));
    expect(commands).toContain(`bun install --frozen-lockfile --production @ ${rel}`);
    expect(commands).toContain(
      `bunx wrangler d1 migrations apply DB --local --env e2e @ ${rel}/apps/web`,
    );
    expect(at("bunx wrangler d1 migrations")).toBeLessThan(
      at("systemctl restart pixelslash-stub pixelslash-web"),
    );
    expect(commands.filter((line) => /build/.test(line))).toEqual([]);
  });

  test("the liveness check is off while the units restart, and on once the release serves", () => {
    const s = setup();
    const { status, commands } = deploy(s, pack("aaaaaaa"));
    expect(status).toBe(0);
    const at = (prefix: string) => commands.findIndex((line) => line.startsWith(prefix));
    expect(at("systemctl stop pixelslash-watchdog.timer")).toBeLessThan(
      at("systemctl restart pixelslash-stub pixelslash-web"),
    );
    expect(at("systemctl restart pixelslash-stub pixelslash-web")).toBeLessThan(
      at("systemctl enable --now --quiet pixelslash-watchdog.timer"),
    );
  });

  test("a rollback to a release with the watchdog turns it back on", () => {
    const s = setup();
    serve(s, "aaaaaaa");
    const { status, commands } = deploy(s, pack("bbbbbbb", { broken: true }));
    expect(status).toBe(1);
    expect(commands.at(-1)).toMatch(/^systemctl enable --now --quiet pixelslash-watchdog\.timer/);
  });

  test("a release that does not come up goes back to the previous one", () => {
    const s = setup();
    serve(s, "aaaaaaa");

    const { status, stderr, commands } = deploy(s, pack("bbbbbbb", { broken: true }));

    expect(status).toBe(1);
    expect(stderr).toContain("going back to aaaaaaa");
    expect(current(s)).toBe(join(s.releases, "aaaaaaa"));
    expect(releaseNames(s)).toEqual(["aaaaaaa"]);
    const restarts = commands.filter((line) => line.startsWith("systemctl restart"));
    expect(restarts.at(-1)).toMatch(/^systemctl restart pixelslash-stub pixelslash-web @/);
    // The state is not touched by a rollback.
    expect(readFileSync(join(s.legacyWeb, ".wrangler/state/v3/builds"), "utf8")).toBe(
      "42 builds\n",
    );
  });

  // Eight sequential deploys of update.sh: too slow for the 5s default on a CI runner.
  test("keeps the last three releases", () => {
    const s = setup();
    for (const sha of ["aaaaaaa", "bbbbbbb", "ccccccc", "ddddddd", "eeeeeee"])
      expect(deploy(s, pack(sha)).status).toBe(0);

    expect(releaseNames(s)).toEqual(["ccccccc", "ddddddd", "eeeeeee"]);
    expect(current(s)).toBe(join(s.releases, "eeeeeee"));
    expect(existsSync(join(s.legacyWeb, ".wrangler/state/v3/builds"))).toBe(true);

    // Going back to a kept release points `current` at it again and copies the secrets in again;
    // it is not unpacked again.
    writeFileSync(join(s.legacyWeb, ".dev.vars.e2e"), "IMAGE_SIGNING_SECRET=rotated\n");
    const back = deploy(s, pack("ddddddd"));
    expect(back.status).toBe(0);
    expect(current(s)).toBe(join(s.releases, "ddddddd"));
    expect(back.commands.some((line) => line.startsWith("bun install"))).toBe(false);
    expect(readFileSync(join(s.releases, "ddddddd/apps/web/dist/server/.dev.vars"), "utf8")).toBe(
      "IMAGE_SIGNING_SECRET=rotated\n",
    );

    // A kept release that fails to go back to is kept: this deploy did not unpack it.
    writeFileSync(join(s.stubs, "bunx"), `#!/usr/bin/env bash\n${bunxBody("exit 1")}\n`);
    expect(deploy(s, pack("ccccccc")).status).toBe(1);
    expect(current(s)).toBe(join(s.releases, "ddddddd"));
    expect(releaseNames(s)).toEqual(["ccccccc", "ddddddd", "eeeeeee"]);
  }, 20_000);

  test("a D1 locked by an upload is tried again", () => {
    const s = setup();
    // wrangler fails on the lock twice, then migrates.
    writeFileSync(
      join(s.stubs, "bunx"),
      [
        "#!/usr/bin/env bash",
        'echo "bunx $* @ $PWD" >>"$STUB_LOG"',
        'n=$(grep -c "^bunx" "$STUB_LOG")',
        '((n > 2)) || { echo "database is locked: SQLITE_BUSY"; exit 1; }',
      ].join("\n"),
    );

    const { status, commands } = deploy(s, pack("aaaaaaa"));

    expect(status).toBe(0);
    expect(current(s)).toBe(join(s.releases, "aaaaaaa"));
    expect(commands.filter((line) => line.startsWith("bunx wrangler d1 migrations"))).toHaveLength(
      3,
    );
  });

  test("the wait for a port ends when its unit has exited", () => {
    const s = setup();
    // systemctl reports the unit waiting to be restarted; nothing listens on port 1.
    writeFileSync(join(s.stubs, "systemctl"), "#!/usr/bin/env bash\necho auto-restart\n");
    const started = Date.now();
    const result = spawnSync(
      "bash",
      ["-c", 'source "$1" && wait_for_port 1 60 pixelslash-web', "_", SCRIPT],
      { env: { ...process.env, PATH: `${s.stubs}:${process.env["PATH"]}` }, encoding: "utf8" },
    );

    expect(result.status).toBe(1);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test("a release that fails to install is deleted and the old one never stops", () => {
    const s = setup();
    serve(s, "aaaaaaa");
    writeFileSync(join(s.stubs, "bun"), "#!/usr/bin/env bash\nexit 1\n");

    const { status, commands } = deploy(s, pack("bbbbbbb"));

    expect(status).toBe(1);
    expect(current(s)).toBe(join(s.releases, "aaaaaaa"));
    expect(releaseNames(s)).toEqual(["aaaaaaa"]);
    expect(commands.filter((line) => line.startsWith("systemctl"))).toEqual([]);
  });

  describe("the retired diff unit", () => {
    test("a CT that still runs pixelslash-diff has it stopped, disabled and its unit file removed", () => {
      const s = setup();
      writeFileSync(join(s.unitDir, "pixelslash-diff.service"), "[Unit]\n");

      const { status, commands } = deploy(s, pack("aaaaaaa"));

      expect(status).toBe(0);
      const at = (prefix: string) => commands.findIndex((line) => line.startsWith(prefix));
      expect(at("systemctl disable --now --quiet pixelslash-diff ")).toBeGreaterThan(-1);
      // The reload after the file is gone is what drops the unit from systemd.
      expect(at("systemctl disable --now --quiet pixelslash-diff ")).toBeLessThan(
        at("systemctl daemon-reload"),
      );
      expect(readdirSync(s.unitDir)).not.toContain("pixelslash-diff.service");
      expect(readdirSync(s.unitDir).toSorted()).toEqual([...UNITS, ...WATCHDOG_UNITS].toSorted());
      expect(commands.filter((line) => /(restart|enable).*pixelslash-diff/.test(line))).toEqual([]);
    });

    test("a CT without it deploys clean, and nothing names pixelslash-diff", () => {
      const s = setup();

      const { status, commands } = deploy(s, pack("aaaaaaa"));

      expect(status).toBe(0);
      expect(commands.filter((line) => line.includes("pixelslash-diff"))).toEqual([]);
      expect(readdirSync(s.unitDir).toSorted()).toEqual([...UNITS, ...WATCHDOG_UNITS].toSorted());
    });
  });

  describe("the retired opencode helper", () => {
    const HELPER_URL = "http://127.0.0.1:4180/v1";

    test("a CT that still runs it has it removed, with the rows that point at it", () => {
      const s = setup();
      writeFileSync(join(s.unitDir, "pixelslash-opencode.service"), "[Unit]\n");
      mkdirSync(dirname(s.helper.switchFile), { recursive: true });
      writeFileSync(s.helper.switchFile, "opencode-go/some-model\n");
      writeFileSync(`${s.helper.switchFile}.bak-haiku`, "opencode-go/other-model\n");
      writeFileSync(s.helper.key, "key\n");
      writeFileSync(s.helper.bin, "");
      s.model("org-helper", HELPER_URL);
      s.model("org-own", "https://models.example/v1");

      const { status, commands } = deploy(s, pack("aaaaaaa"));

      expect(status).toBe(0);
      expect(
        commands.some((line) =>
          line.startsWith("systemctl disable --now --quiet pixelslash-opencode "),
        ),
      ).toBe(true);
      expect(readdirSync(s.unitDir)).not.toContain("pixelslash-opencode.service");
      for (const file of [
        s.helper.switchFile,
        `${s.helper.switchFile}.bak-haiku`,
        s.helper.key,
        s.helper.bin,
      ])
        expect(existsSync(file)).toBe(false);
      expect(s.models()).toEqual([{ orgId: "org-own", baseUrl: "https://models.example/v1" }]);
    });

    test("a clean CT deploys and no helper unit is touched", () => {
      const s = setup();
      s.model("org-own", "https://models.example/v1");

      const { status, commands } = deploy(s, pack("aaaaaaa"));

      expect(status).toBe(0);
      expect(commands.filter((line) => line.includes("pixelslash-opencode"))).toEqual([]);
      expect(s.models()).toEqual([{ orgId: "org-own", baseUrl: "https://models.example/v1" }]);
    });
  });

  describe("error reporting (PS-227)", () => {
    const DSN = "https://publickey@o1.ingest.example/42";

    test("with no DSN the secrets are copied as they are", () => {
      const s = setup();
      expect(deploy(s, pack("aaaaaaa")).status).toBe(0);
      expect(varsOf(join(s.releases, "aaaaaaa"))).toBe("IMAGE_SIGNING_SECRET=ct-secret\n");
    });

    test("a DSN the CT holds gets the release's sha and the lan environment", () => {
      const s = setup();
      writeFileSync(
        join(s.legacyWeb, ".dev.vars.e2e"),
        `IMAGE_SIGNING_SECRET=ct-secret\nSENTRY_DSN=${DSN}\n`,
      );
      const { status, stderr, commands } = deploy(s, pack("abc1234"));
      const rel = join(s.releases, "abc1234");

      expect(status).toBe(0);
      expect(varsOf(rel).split("\n").toSorted()).toEqual(
        [
          "",
          "IMAGE_SIGNING_SECRET=ct-secret",
          `SENTRY_DSN=${DSN}`,
          "SENTRY_ENVIRONMENT=lan",
          "SENTRY_RELEASE=abc1234",
        ].toSorted(),
      );
      expect(statSync(join(rel, "apps/web/dist/server/.dev.vars")).mode & 0o777).toBe(0o600);
      // The shared secrets file is not stamped with a release: that is each release's own.
      expect(readFileSync(join(s.legacyWeb, ".dev.vars.e2e"), "utf8")).not.toContain(
        "SENTRY_RELEASE",
      );
      expect([stderr, ...commands].join("\n")).not.toContain(DSN);
    });

    test("a DSN carried in the tarball is saved for the next release, and printed nowhere", () => {
      const s = setup();
      const { status, stderr, commands } = deploy(s, pack("aaaaaaa", { sentryDsn: DSN }));

      expect(status).toBe(0);
      expect(readFileSync(join(s.legacyWeb, ".dev.vars.e2e"), "utf8")).toContain(
        `SENTRY_DSN=${DSN}`,
      );
      expect(statSync(join(s.legacyWeb, ".dev.vars.e2e")).mode & 0o777).toBe(0o600);
      expect(varsOf(join(s.releases, "aaaaaaa"))).toContain("SENTRY_RELEASE=aaaaaaa");
      expect(existsSync(join(s.releases, "aaaaaaa/.sentry-dsn"))).toBe(false);
      expect([stderr, ...commands].join("\n")).not.toContain(DSN);

      // The next release carries none, and reports as itself.
      expect(deploy(s, pack("bbbbbbb")).status).toBe(0);
      const next = varsOf(join(s.releases, "bbbbbbb"));
      expect(next).toContain(`SENTRY_DSN=${DSN}`);
      expect(next).toContain("SENTRY_RELEASE=bbbbbbb");
      expect(next).not.toContain("SENTRY_RELEASE=aaaaaaa");
    });
  });

  describe("the GitHub App (PS-23)", () => {
    const KEY = Buffer.from(
      "-----BEGIN RSA PRIVATE KEY-----\nfake\n-----END RSA PRIVATE KEY-----\n",
    ).toString("base64");

    test("the App's id, key and the public URL are saved for every later release, printed nowhere", () => {
      const s = setup();
      const carried = {
        ".github-app-id": "123456",
        ".github-app-key": KEY,
        ".github-app-api-base": "https://api.github.com",
        ".public-url": "http://pixelslash.lan:3000",
      };
      const { status, stderr, commands } = deploy(s, pack("aaaaaaa", { carried }));

      expect(status).toBe(0);
      const shared = readFileSync(join(s.legacyWeb, ".dev.vars.e2e"), "utf8");
      expect(shared).toContain("GITHUB_APP_ID=123456");
      expect(shared).toContain(`GITHUB_APP_PRIVATE_KEY=${KEY}`);
      expect(shared).toContain("GITHUB_APP_API_BASE=https://api.github.com");
      expect(shared).toContain("PIXELSLASH_PUBLIC_URL=http://pixelslash.lan:3000");
      expect(statSync(join(s.legacyWeb, ".dev.vars.e2e")).mode & 0o777).toBe(0o600);
      for (const file of Object.keys(carried))
        expect(existsSync(join(s.releases, "aaaaaaa", file))).toBe(false);
      expect([stderr, ...commands].join("\n")).not.toContain(KEY);

      // The next release carries none and keeps them; a new id replaces the old one.
      expect(deploy(s, pack("bbbbbbb", { carried: { ".github-app-id": "654321" } })).status).toBe(
        0,
      );
      const next = varsOf(join(s.releases, "bbbbbbb"));
      expect(next).toContain(`GITHUB_APP_PRIVATE_KEY=${KEY}`);
      expect(next).toContain("GITHUB_APP_ID=654321");
      expect(next).not.toContain("GITHUB_APP_ID=123456");
    });
  });
});
