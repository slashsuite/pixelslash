import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, test, vi } from "vitest";
import type { ExplainQueue } from "#/ai/explain-queue";
import type { Reading } from "#/lib/reading";
import { orgBlobs, rawStore, type SweepBlobStore } from "#/storage/blobs";
import { signedImagePath, verifySignedImagePath } from "#/storage/signed";
import { testDb } from "#/test/store";
import {
  createApplicationEnv,
  type ApplicationServices,
  type ApplicationVars,
} from "./application-env";
import { overLimit } from "./rate-limit";

const bases = {
  GITHUB_OAUTH_BASE: "https://github.com",
  GITHUB_API_BASE: "https://api.github.com",
};

function instance(id: string, size: Reading<number>) {
  const vars: ApplicationVars = { ...bases, IMAGE_SIGNING_SECRET: id, MODEL_KEY_SECRET: id };
  const read = vi.fn(() => vars);
  const db = testDb();
  const keys = new Set<string>();
  const store: SweepBlobStore = {
    put: async (key) => {
      keys.add(key);
    },
    has: async (key) => keys.has(key),
    get: vi.fn(),
    delete: vi.fn(),
    list: vi.fn(),
    listPage: vi.fn(),
    deleteMany: vi.fn(),
  };
  const raw = rawStore(store);
  const sendBatch = vi.fn<ExplainQueue["sendBatch"]>().mockResolvedValue(id);
  const api = { limit: vi.fn().mockResolvedValue({ success: false }) };
  const signIn = { limit: vi.fn().mockResolvedValue({ success: false }) };
  const services = {
    database: vi.fn(() => db),
    databaseBytes: vi.fn(async function (this: ApplicationServices) {
      expect(this).toBe(services);
      return size;
    }),
    blobStore: vi.fn(() => raw),
    sweepStore: vi.fn(() => raw),
    explainQueue: vi.fn(() => ({ sendBatch })),
    apiRateLimit: vi.fn(() => (size.ok ? api : undefined)),
    signInRateLimit: vi.fn(() => (size.ok ? signIn : undefined)),
  } satisfies ApplicationServices;
  const app = createApplicationEnv(read, services);
  return { app, vars, read, services, db, raw, keys, sendBatch, api, signIn };
}

test("two applications open nothing on construction and keep their services separate", async () => {
  const success = { ok: true, value: 123 } as const;
  const failure = { ok: false, why: "unavailable" } as const;
  const a = instance("a", success),
    b = instance("b", failure);
  for (const fixture of [a, b]) {
    expect(fixture.read).not.toHaveBeenCalled();
    for (const provider of Object.values(fixture.services)) expect(provider).not.toHaveBeenCalled();
    expect(fixture.app.database()).toBe(fixture.db);
    expect(fixture.app.blobStore()).toBe(fixture.raw);
    expect(fixture.app.sweepStore()).toBe(fixture.raw);
  }
  expect(await b.app.databaseBytes()).toBe(failure);
  expect(await a.app.databaseBytes()).toBe(success);
  const key = "builds/example.png";
  await orgBlobs(a.app.blobStore(), "one").put(key, new ArrayBuffer(1), "image/png");
  expect(a.keys).toEqual(new Set(["orgs/one/" + key]));
  expect(await orgBlobs(b.app.blobStore(), "one").has(key)).toBe(false);
  expect(await orgBlobs(a.app.sweepStore(), "two").has(key)).toBe(false);
  expect(await orgBlobs(a.app.blobStore(), "one").has(key)).toBe(true);

  expect(await overLimit(a.app.apiRateLimit(), "api")).toBe(true);
  expect(await overLimit(a.app.signInRateLimit(), "login")).toBe(true);
  expect(a.api.limit).toHaveBeenCalledExactlyOnceWith({ key: "api" });
  expect(a.signIn.limit).toHaveBeenCalledExactlyOnceWith({ key: "login" });
  expect(b.app.apiRateLimit()).toBeUndefined();
  expect(b.app.signInRateLimit()).toBeUndefined();

  const batch = [{ body: { kind: "summary", buildId: "build" } }] satisfies Parameters<
    ExplainQueue["sendBatch"]
  >[0];
  const error = new Error("queue unavailable");
  b.sendBatch.mockRejectedValueOnce(error);
  await expect(a.app.explainQueue().sendBatch(batch)).resolves.toBe("a");
  await expect(b.app.explainQueue().sendBatch(batch)).rejects.toBe(error);
  for (const fixture of [a, b]) expect(fixture.sendBatch.mock.calls[0]?.[0]).toBe(batch);
});

test("a signed image URL works only with the issuing application's secret", async () => {
  const a = instance("a", { ok: true, value: 1 }).app;
  const b = instance("b", { ok: true, value: 2 }).app;
  const key = "orgs/one/builds/example.png";
  const path = await signedImagePath(key, a.imageSigningSecret(), 100);
  const { searchParams } = new URL(path, "https://example.org");
  const expires = searchParams.get("exp"),
    sig = searchParams.get("sig");
  const verify = (secret: string) => verifySignedImagePath({ key, expires, sig, secret, now: 101 });
  expect(await verify(b.imageSigningSecret())).toBe(false);
  expect(await verify(a.imageSigningSecret())).toBe(true);
  expect(b.modelKeySecret()).toBe("b");
  expect(a.modelKeySecret()).toBe("a");
});

test("clients and malformed plan warnings belong to one instance", () => {
  using warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const a = instance("a", { ok: true, value: 1 }),
    b = instance("b", { ok: true, value: 2 });
  for (const { app, vars } of [a, b]) {
    Object.assign(vars, {
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: "key",
      GITHUB_STATUS_TOKEN: "token",
      PIXELSLASH_PLANS: "invalid",
    });
    expect(app.plans()).toEqual(new Map());
    expect(app.plans()).toEqual(new Map());
  }
  expect(warning).toHaveBeenCalledTimes(2);
  expect(warning).toHaveBeenCalledWith("PIXELSLASH_PLANS is not JSON; treating it as no plans");
  const first = a.app.checkRunDeps(b.db),
    second = b.app.checkRunDeps(a.db);
  expect(first.db).toBe(b.db);
  expect(second.db).toBe(a.db);
  expect(first.app).toBeTruthy();
  expect(first.token).toBeTruthy();
  expect(second.app).not.toBe(first.app);
  expect(second.token).not.toBe(first.token);
  a.vars.GITHUB_APP_PRIVATE_KEY = "changed";
  a.vars.GITHUB_STATUS_TOKEN = "changed";
  expect(a.app.checkRunDeps(a.db).app).toBe(first.app);
  expect(a.app.checkRunDeps(a.db).token).toBe(first.token);
  a.vars.GITHUB_APP_PRIVATE_KEY = "";
  expect(a.app.checkRunDeps(a.db).app).toBeNull();
  expect(a.app.githubChecksConfigured()).toBe(true);
  a.vars.GITHUB_STATUS_TOKEN = "";
  expect(a.app.checkRunDeps(a.db).token).toBeNull();
  expect(a.app.githubChecksConfigured()).toBe(false);
  expect(b.app.checkRunDeps(b.db).app).toBe(second.app);
});

test("production defaults, refusal and live configuration", async () => {
  const { app, vars } = instance("", { ok: true, value: 1 });
  expect(app.startRefusal()).toBeNull();
  vars.GITHUB_OAUTH_BASE = "https://stub.invalid";
  expect(app.startRefusal()).toContain("GITHUB_OAUTH_BASE is https://stub.invalid");
  vars.GITHUB_OAUTH_BASE = bases.GITHUB_OAUTH_BASE;
  vars.GOOGLE_OAUTH_BASE = "https://stub.invalid";
  expect(app.startRefusal()).toBe(
    "refusing to start: GOOGLE_OAUTH_BASE is https://stub.invalid, but a production build signs in with Google itself (leave it empty). Another base is the e2e stand-in, which lets anyone sign in as anyone.",
  );
  expect(app.githubConfig).toThrow("GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET must be set");
  expect(app.imageSigningSecret).toThrow("IMAGE_SIGNING_SECRET must be set to sign image URLs");
  expect(app.googleConfig()).toBeNull();
  expect(app.githubChecksConfigured()).toBe(false);
  expect(app.retentionDelete()).toBe(false);
  expect(app.diffLimitMpx()).toBeUndefined();
  expect(app.defaultDiffLocation()).toBe("server");
  expect(app.modelHosts()).toEqual({ allowPrivate: false });
  await expect(app.modelFetch()("http://127.0.0.1", {})).rejects.toThrow("loopback");
  expect(app.sentryConfig()).toBeNull();
  expect(app.renderDispatch()).toBeUndefined();
  expect(app.modelKeySecret()).toBeUndefined();
  Object.assign(vars, {
    GOOGLE_OAUTH_BASE: "",
    GITHUB_CLIENT_ID: "id",
    GITHUB_CLIENT_SECRET: "secret",
    GOOGLE_CLIENT_ID: "google",
    GOOGLE_CLIENT_SECRET: "secret",
    PIXELSLASH_RETENTION_DELETE: "true",
    PIXELSLASH_RETENTION_DAYS: "5",
    PIXELSLASH_RETENTION_MAIN_DAYS: "10",
    PIXELSLASH_ALLOW_PRIVATE_MODEL_HOSTS: "1",
    DIFF_LIMIT_MPX: "24.5",
    DEFAULT_DIFF_LOCATION: "ci",
    SENTRY_DSN: " dsn ",
    SENTRY_RELEASE: " sha ",
    SENTRY_ENVIRONMENT: " self-host ",
    RENDER_URL: "https://render.invalid",
    PIXELSLASH_ADMIN_LOGINS: "admin",
    PIXELSLASH_PUBLIC_URL: "https://public.invalid",
    MIN_CLI_VERSION: "1.2.3",
    PIXELSLASH_ALERT_WEBHOOK_URL: "https://alert.invalid",
  });
  expect(app.githubConfig()).toMatchObject({ clientId: "id", clientSecret: "secret" });
  expect(app.googleConfig()?.clientId).toBe("google");
  vars.PIXELSLASH_ALLOWED_GITHUB_LOGINS = "one";
  expect(app.googleConfig()).toBeNull();
  expect(app.retentionDelete()).toBe(true);
  expect(app.retentionDays()).toBe(5);
  expect(app.retentionMainDays()).toBe(10);
  expect(app.modelHosts()).toEqual({ allowPrivate: true });
  expect(app.diffLimitMpx()).toBe(24.5);
  expect(app.defaultDiffLocation()).toBe("ci");
  expect(app.sentryConfig()).toEqual({ dsn: "dsn", release: "sha", environment: "self-host" });
  expect(app.releaseSha()).toBe("sha");
  expect(app.renderDispatch()).toEqual({ url: "https://render.invalid" });
  expect(app.adminLogins()).toBe("admin");
  expect(app.publicUrl()).toBe("https://public.invalid");
  expect(app.minCliVersion()).toBe("1.2.3");
  expect(app.alertWebhookUrl()).toBe("https://alert.invalid");
});

const web = resolve(import.meta.dirname, "../..");

function runBun(code: string) {
  return Bun.spawnSync([process.execPath, "--no-env-file", "-e", code], {
    cwd: web,
    env: { PATH: process.env.PATH },
  });
}

test("a clean Bun process imports the real factory and propagates provider failures", () => {
  const script = `
 import {createApplicationEnv} from "./src/server/application-env.ts";
 const app=createApplicationEnv(()=>({GITHUB_API_BASE:"https://api.github.com",GITHUB_OAUTH_BASE:"https://github.com",SENTRY_RELEASE:" native "}),{
 databaseBytes:async()=>({ok:true,value:123}),
 explainQueue:()=>({sendBatch:async()=>{throw new Error("delivery rejected")}}),
 });
 console.log(JSON.stringify([Bun.version,app.startRefusal(),app.releaseSha(),await app.databaseBytes()]));
 `;
  const ok = runBun(script);
  expect(ok.stderr.toString()).toBe("");
  expect(ok.exitCode).toBe(0);
  expect(ok.stdout.toString().trim()).toBe(
    JSON.stringify([Bun.version, null, "native", { ok: true, value: 123 }]),
  );
  const failed = runBun(script + "await app.explainQueue().sendBatch([])");
  expect(failed.exitCode).toBe(1);
  expect(failed.stderr.toString()).toContain("error: delivery rejected");
});

function checkDependency(path: string) {
  if (
    /cloudflare:|@sentry\/cloudflare|(?:^|\/)(?:miniflare|workerd|drizzle-orm\/d1)(?:\/|$)|(?:^|\/)src\/server(?:\/env)?\.ts$|diff-module\.workerd/.test(
      path,
    )
  )
    throw new Error("Worker dependency: " + path);
}

async function inspectChunks(outputs: Bun.BuildArtifact[]) {
  const chunks = new Set(outputs.map((o) => resolve(o.path)));
  const scan = new Bun.Transpiler({ loader: "js", target: "bun" });
  await Promise.all(
    outputs.map(async (output) => {
      if (!output.path.endsWith(".js")) throw new Error("unexpected output: " + output.path);
      for (const { path } of scan.scanImports(await output.text())) {
        checkDependency(path);
        if (
          !isBuiltin(path) &&
          !(path.startsWith(".") && chunks.has(resolve(dirname(output.path), path)))
        )
          throw new Error("unresolved import: " + path);
      }
    }),
  );
}

// Inspect resolved files even when tree-shaken. Scan the emitted chunks too, since Bun's
// output metadata can omit runtime imports (including dynamic imports of builtins).
async function inspectBundle(entry: string) {
  const entrypoints = [entry];
  const options = { entrypoints, splitting: true, metafile: true };
  const build = await Bun.build({ ...options, target: "bun", packages: "bundle" });
  if (!build.success || !build.metafile) throw new Error("missing Bun bundle metadata");
  for (const [path, input] of Object.entries(build.metafile.inputs)) {
    checkDependency(path);
    for (const edge of input.imports) {
      checkDependency(edge.path);
      if (edge.original) checkDependency(edge.original);
      if (edge.external && !isBuiltin(edge.path))
        throw new Error("external dependency: " + edge.path);
    }
  }
  await inspectChunks(build.outputs);
  return Object.keys(build.metafile.inputs).map((path) => resolve(path));
}

test("the factory bundles for Bun with the default engine resolution", async () => {
  const inputs = await inspectBundle(join(web, "src/server/application-env.ts"));
  expect(inputs).toContain(join(web, "src/server/application-env.ts"));
  expect(inputs).toContain(join(web, "src/ai/model.ts"));
  expect(inputs.some((path) => path.endsWith("/engine/src/diff-module.bun.ts"))).toBe(true);
});

test("the bundle guard catches a lazily imported Worker facade", async () => {
  const dir = mkdtempSync(join(tmpdir(), "application-env-"));
  try {
    const entry = join(dir, "entry.ts");
    const facade = join(dir, "src/server/env.ts");
    mkdirSync(dirname(facade), { recursive: true });
    writeFileSync(facade, "export const value=1");
    writeFileSync(entry, 'export const load=()=>import("./src/server/env.ts")');
    await expect(inspectBundle(entry)).rejects.toThrow(/Worker dependency: .*src\/server\/env.ts/);
    writeFileSync(entry, 'export const load=()=>import("cloudflare:workers")');
    const external = ["cloudflare:workers"];
    const build = await Bun.build({ entrypoints: [entry], target: "bun", external });
    await expect(inspectChunks(build.outputs)).rejects.toThrow(
      "Worker dependency: cloudflare:workers",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
