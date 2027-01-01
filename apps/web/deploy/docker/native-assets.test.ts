import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { openClientAssets } from "./native-assets";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(() =>
  cleanups
    .splice(0)
    .toReversed()
    .reduce((pending, cleanup) => pending.finally(cleanup), Promise.resolve()),
);

const reserved = "health api auth _admin _serverFn images orgs projects settings".split(" ");
const mime = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};
const publicFiles = ["favicon.svg", "fonts/OFL.txt", "fonts/inter-latin-wght-normal.woff2"];
const largeSize = 64 * 1024 * 1024;

function tree() {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "pixelslash-client-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function put(root: string, name: string, bytes: string | Uint8Array = "") {
  const path = join(root, name);
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, bytes);
  return path;
}

function loopback(lookup: ReturnType<typeof openClientAssets>) {
  const misses: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const asset = lookup(req);
      if (asset) return asset;
      misses.push(new URL(req.url).pathname);
      return new Response(null, { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: server.url, misses };
}

function request(path: string, init?: RequestInit) {
  return new Request("http://127.0.0.1" + path, init);
}

function wireHeaders(response: Response, type: string, length: number, head: boolean) {
  const headers = response.headers;
  expect(response.status).toBe(200);
  expect(headers.get("content-type")).toBe(type);
  expect(headers.get("cache-control")).toBe("no-cache");
  const contentLength = headers.get("content-length");
  const framing = contentLength === null && !head ? [null, "chunked"] : [String(length), null];
  expect([contentLength, headers.get("transfer-encoding")]).toEqual(framing);
  for (const name of ["etag", "last-modified", "content-range", "accept-ranges"]) {
    expect(headers.has(name)).toBe(false);
  }
}

async function checkAsset(url: URL, type: string, bytes: Buffer, headers: HeadersInit = {}) {
  const get = await fetch(url, { headers });
  wireHeaders(get, type, bytes.length, false);
  const received = Buffer.from(await get.arrayBuffer());
  expect(received.length).toBe(bytes.length);
  expect(received.equals(bytes)).toBe(true);
  const head = await fetch(url, { headers, method: "HEAD" });
  wireHeaders(head, type, bytes.length, true);
  expect((await head.arrayBuffer()).byteLength).toBe(0);
}

async function checkMisses(endpoint: ReturnType<typeof loopback>, paths: string[]) {
  const results = await Promise.all(paths.map((path) => fetch(new URL(path, endpoint.url))));
  expect(results.map(({ status }) => status)).toEqual(paths.map(() => 404));
  expect(endpoint.misses.toSorted()).toEqual(paths.toSorted());
}

it("isolates client trees and decodes each path segment once", async () => {
  const left = tree();
  const right = tree();
  const name = "assets/nested/A café %2F?#.js";
  put(left, name, "left");
  put(right, name, "right");
  const lookup = openClientAssets(left);
  const path = "/assets/nested/A%20caf%C3%A9%20%252F%3F%23.js";
  expect(await lookup(request(path + "?raw=%ZZ"))?.text()).toBe("left");
  expect(await openClientAssets(right)(request(path))?.text()).toBe("right");

  const escapes = ["%2f", "%5C", "%zz", "%ff", "%00"];
  for (const miss of [
    ...escapes.map((escape) => path.replace("%252F", escape)),
    path.replace("A%", "a%"),
    path.replace("/nested/", "/nested//"),
    "/assets/nested/",
    "/assets/nested/%252e%252e/chunk.js",
  ])
    expect(lookup(request(miss))).toBeNull();

  const post = request(path, { method: "POST", body: "still readable" });
  expect(lookup(post)).toBeNull();
  expect(post.bodyUsed).toBe(false);
  expect(post.url).toBe("http://127.0.0.1" + path);
  expect(await post.text()).toBe("still readable");
});

it("distinguishes visible traversal from Request URL normalization", async () => {
  const root = tree();
  put(root, "assets/chunk.js", "chunk");
  const lookup = openClientAssets(root);
  const normalized = request("/assets/nested/%2e%2e/chunk.js");
  expect(new URL(normalized.url).pathname).toBe("/assets/chunk.js");
  expect(await lookup(normalized)?.text()).toBe("chunk");
  const hostless = request("/assets/chunk.js");
  Object.defineProperty(hostless, "url", { value: "/assets/chunk.js?ignored" });
  expect(await lookup(hostless)?.text()).toBe("chunk");
  for (const alias of ["/assets/%2e", "/assets/.", "/assets/nested/%2e%2e", "/assets/nested/.."]) {
    const visible = request("/assets/chunk.js");
    Object.defineProperty(visible, "url", { value: "http://127.0.0.1" + alias + "/chunk.js" });
    expect(lookup(visible)).toBeNull();
  }
});

it("excludes hidden files, source maps and known controls", () => {
  const root = tree();
  put(root, "favicon.svg");
  const excluded = [
    ".env",
    ".vite/manifest.json",
    "assets/.hidden/chunk.js",
    "assets/.chunk.js",
    "assets/chunk.js.map",
    "_headers",
    "_redirects",
    "assets/_headers",
  ];
  for (const name of excluded) put(root, name);
  const lookup = openClientAssets(root);
  for (const name of excluded) expect(lookup(request("/" + name))).toBeNull();
});

it.each(reserved)("rejects collisions with /%s and its descendants", (route) => {
  const root = tree();
  put(root, "favicon.svg");
  const file = put(root, route);
  expect(() => openClientAssets(root)).toThrow("Reserved client asset path");
  fs.rmSync(file);
  put(root, route + "/.hidden/_headers");
  expect(() => openClientAssets(root)).toThrow("Reserved client asset path");
});

it.each([
  "worker.js",
  "wrangler.json",
  "_routes.json",
  "fonts/private.woff2",
  "assets/chunk.JS",
  "assets/private.pem",
  "assets/bad\\name.js",
])("rejects %s", (name) => {
  const root = tree();
  put(root, name);
  expect(() => openClientAssets(root)).toThrow(/Unexpected client asset|Unsafe client asset name/);
});

it("rejects invalid, empty and linked roots and unsafe entries below exclusions", () => {
  const sentinel = put(tree(), "favicon.svg", "outside");
  const root = tree();
  put(root, ".vite/manifest.json");
  expect(() => openClientAssets("relative")).toThrow("must be absolute");
  expect(() => openClientAssets(join(root, "missing"))).toThrow("Cannot read client asset tree");
  expect(() => openClientAssets(sentinel)).toThrow("Invalid client asset directory");
  expect(() => openClientAssets(root)).toThrow("tree is empty");
  const linked = join(root, "linked");
  fs.symlinkSync(dirname(sentinel), linked);
  expect(() => openClientAssets(linked + "/")).toThrow("Invalid client asset directory");
  expect(() => openClientAssets(root)).toThrow("Unsafe client asset entry");
  fs.rmSync(linked);
  for (const makeLink of [fs.symlinkSync, fs.linkSync]) {
    const hidden = join(root, ".vite/linked.js");
    makeLink(sentinel, hidden);
    expect(() => openClientAssets(root)).toThrow("Unsafe client asset entry");
    fs.rmSync(hidden);
  }
  expect(Bun.spawnSync(["mkfifo", join(root, ".vite/pipe")]).exitCode).toBe(0);
  expect(() => openClientAssets(root)).toThrow("Unsafe client asset entry");
  expect(fs.readFileSync(sentinel, "utf8")).toBe("outside");
});

it("serves complete bytes and HEAD metadata over Bun HTTP", async () => {
  const root = tree();
  const files = [
    ["favicon.svg", Buffer.from("<svg/>"), mime[".svg"]],
    ["fonts/inter-latin-wght-normal.woff2", Buffer.from([0, 255, 128]), mime[".woff2"]],
    ["assets/nested/chunk.js", Buffer.alloc(1024 * 1024, 97), mime[".js"]],
    ["assets/style.css", Buffer.alloc(0), mime[".css"]],
  ] as const;
  for (const [name, bytes] of files) put(root, name, bytes);
  const endpoint = loopback(openClientAssets(root));
  const checks = files.map(([name, bytes, type]) =>
    checkAsset(new URL(name + "?v=1", endpoint.url), type, bytes),
  );
  await Promise.all(checks);
  expect(endpoint.misses).toEqual([]);
  await checkMisses(endpoint, ["/", "/docs", "/api/v1/status", "/auth/github", "/_serverFn/ping"]);
});

it.each([
  ["If-None-Match", '"nonmatching"'],
  ["If-Modified-Since", "Thu, 01 Jan 2099 00:00:00 GMT"],
  ["Range", "bytes=1-2"],
  ["Range", "bytes=1048576-"],
])("ignores %s: %s over Bun HTTP", async (header, value) => {
  const root = tree();
  const bytes = Buffer.alloc(1024 * 1024, 97);
  put(root, "assets/chunk.js", bytes);
  const { url, misses } = loopback(openClientAssets(root));
  await checkAsset(new URL("assets/chunk.js", url), mime[".js"], bytes, { [header]: value });
  expect(misses).toEqual([]);
});

it("returns a generic 500 over HTTP for missing or truncated indexed files", async () => {
  const root = tree();
  const missing = put(root, "assets/missing.js", "bytes");
  const shortened = put(root, "assets/short.css", "bytes");
  const { url, misses } = loopback(openClientAssets(root));
  fs.rmSync(missing);
  fs.truncateSync(shortened, 1);
  const names = ["assets/missing.js", "assets/short.css"];
  await Promise.all(
    names.map(async (name) => {
      const path = new URL(name, url);
      const get = await fetch(path);
      const head = await fetch(path, { method: "HEAD" });
      expect([get.status, head.status]).toEqual([500, 500]);
      for (const response of [get, head])
        expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await get.text()).toBe("Client asset unavailable");
      expect(await head.text()).toBe("");
    }),
  );
  expect(misses).toEqual([]);
});

function openDescriptors(path: string) {
  return fs.readdirSync("/proc/self/fd", "utf8").filter((fd) => {
    try {
      return fs.readlinkSync(join("/proc/self/fd", fd)) === path;
    } catch {
      return false;
    }
  }).length;
}

it.skipIf(process.platform !== "linux").each([
  { name: "early EOF", interrupt: (path: string) => fs.truncateSync(path, 0) },
  {
    name: "client disconnect",
    interrupt: (_path: string, client: AbortController) => client.abort(),
  },
])("closes the file after $name", async ({ interrupt }) => {
  const root = tree();
  const path = put(root, "assets/large.js");
  fs.truncateSync(path, largeSize);
  const { url, misses } = loopback(openClientAssets(root));
  const client = new AbortController();
  const response = await fetch(new URL("assets/large.js", url), { signal: client.signal });
  wireHeaders(response, mime[".js"], largeSize, false);
  expect(openDescriptors(path)).toBe(1);
  interrupt(path, client);
  await expect(response.arrayBuffer()).rejects.toBeInstanceOf(Error);
  await expect.poll(() => openDescriptors(path)).toBe(0);
  expect(misses).toEqual([]);
});

function filesIn(root: string) {
  return fs
    .readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((name) => fs.lstatSync(join(root, name)).isFile());
}

function builtType(name: string) {
  const ext = extname(name);
  const types: Readonly<Record<string, string>> = mime;
  const type = types[ext];
  if (!type) throw new Error("Unexpected client build extension: " + ext);
  return type;
}

const builtRoot = process.env.PIXELSLASH_NATIVE_CLIENT_ROOT;
it.skipIf(builtRoot === undefined)("checks the selected client build", async () => {
  const root = String(builtRoot);
  const endpoint = loopback(openClientAssets(root));
  const publicRoot = resolve(import.meta.dirname, "../../public");
  expect(filesIn(publicRoot).toSorted()).toEqual(publicFiles);
  const files = filesIn(root);
  expect(files.filter((name) => !name.startsWith("assets/")).toSorted()).toEqual(publicFiles);
  for (const name of publicFiles) {
    const original = fs.readFileSync(join(publicRoot, name));
    expect(fs.readFileSync(join(root, name)).equals(original)).toBe(true);
  }
  expect(new Set(files.map((name) => extname(name)))).toEqual(new Set(Object.keys(mime)));
  await Promise.all(
    files.map((name) => {
      const path = name.split("/").map(encodeURIComponent).join("/");
      return checkAsset(
        new URL(path, endpoint.url),
        builtType(name),
        fs.readFileSync(join(root, name)),
      );
    }),
  );
  const routes = reserved.map((name) => "/" + name);
  await checkMisses(endpoint, ["/", "/docs", "/assets/missing.js", ...routes]);
});
