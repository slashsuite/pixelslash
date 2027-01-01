import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { run } from "../src/run.ts";
import { SERVER, USER_TOKEN, fakeApi, home } from "./remote-support.ts";
import { capture, cleanup } from "./support.ts";

afterAll(cleanup);

const result = { api_version: 1, id: "o1", name: "Lab Team", created: true };
const path = "/api/v1/orgs";

test("org create help and invalid arguments need no server", async () => {
  const api = fakeApi();
  const cap = capture();
  expect(await run(["org", "create", "--help"], cap.io, { fetch: api.fetch })).toBe(0);
  expect(cap.stdout).toContain(
    "pixelslash org create NAME [--server URL] [--token-path PATH] [--config FILE] [--json]",
  );
  const invalid = [
    [],
    ["list"],
    ["create"],
    ["create", "  "],
    ["create", "--json"],
    ["create", "Lab", "extra"],
    ["create", "Lab", "--org", "o1"],
  ];
  const codes = await Promise.all(
    invalid.map((args) =>
      run(["org", ...args], capture().io, {
        fetch: api.fetch,
        env: { PIXELSLASH_TOKEN: USER_TOKEN, PIXELSLASH_SERVER: SERVER },
      }),
    ),
  );
  expect(codes).toEqual(invalid.map(() => 2));
  expect(api.seen).toHaveLength(0);
});

test("create sends only the name and uses config, token file and server override", async () => {
  const env = await home();
  const config = join(env.HOME, "config.json");
  const tokenPath = join(env.HOME, "token");
  await Bun.write(
    config,
    JSON.stringify({ baseUrl: SERVER, routes: ["/"], upload: { server: SERVER } }),
  );
  await Bun.write(tokenPath, USER_TOKEN + "\n");
  const api = fakeApi();
  const args = ["org", "create", result.name, "--token-path", tokenPath, "--config", config];
  const invoke = async (...extra: string[]) => {
    const cap = capture();
    const code = await run([...args, ...extra], cap.io, { env, fetch: api.fetch });
    expect(code).toBe(0);
    expect(cap.stderr).toBe("");
    return cap.stdout;
  };
  api.replies[path] = result;
  expect(await invoke()).toBe("created: Lab Team o1\n");
  expect(api.seen[0]).toMatchObject({
    method: "POST",
    auth: "Bearer " + USER_TOKEN,
    body: JSON.stringify({ name: result.name }),
  });
  expect(api.seen[0]?.url.href).toBe(SERVER + path);
  const repeat = { ...result, created: false };
  api.replies[path] = repeat;
  expect(await invoke("--server", "https://override.example")).toBe(
    "already exists: Lab Team o1\n",
  );
  expect(api.seen[1]?.url.href).toBe("https://override.example" + path);
  expect(JSON.parse(await invoke("--json"))).toEqual(repeat);
  api.replies[path] = { ...repeat, name: USER_TOKEN };
  expect(await invoke("--json")).not.toContain(USER_TOKEN);
});

test("server refusal exits 1 without printing even an echoed credential", async () => {
  const cap = capture();
  const code = await run(["org", "create", "Lab", "--json"], cap.io, {
    env: { PIXELSLASH_TOKEN: USER_TOKEN, PIXELSLASH_SERVER: SERVER },
    fetch: async () =>
      Response.json(
        { error: { code: "conflict", message: "ambiguous " + USER_TOKEN } },
        { status: 409 },
      ),
  });
  expect(code).toBe(1);
  expect(cap.stdout).toBe("");
  expect(cap.stderr).toContain("ambiguous");
  expect(cap.stderr).not.toContain(USER_TOKEN);
});

test("an unreachable server exits 1", async () => {
  const cap = capture();
  const code = await run(["org", "create", "Lab"], cap.io, {
    env: { PIXELSLASH_TOKEN: USER_TOKEN, PIXELSLASH_SERVER: SERVER },
    fetch: async () => {
      throw new Error("offline");
    },
  });
  expect(code).toBe(1);
  expect(cap.stdout).toBe("");
  expect(cap.stderr).toContain("offline");
});
