import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { extname, isAbsolute, join, resolve } from "node:path";

const reserved = new Set([
  "health",
  "api",
  "auth",
  "_admin",
  "_serverFn",
  "images",
  "orgs",
  "projects",
  "settings",
]);
const publicTypes = new Map([
  ["favicon.svg", "image/svg+xml"],
  ["fonts/OFL.txt", "text/plain; charset=utf-8"],
  ["fonts/inter-latin-wght-normal.woff2", "font/woff2"],
]);
const chunkTypes = new Map([
  [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
]);
const controls = new Set(["_headers", "_redirects"]);

type Asset = { path: string; size: number; type: string };

function safeSegment(segment: string) {
  return (
    segment !== "" &&
    segment !== "." &&
    segment !== ".." &&
    !Array.from(segment).some((char) => {
      const code = char.charCodeAt(0);
      return code < 32 || code === 127 || char === "/" || char === "\\";
    })
  );
}

function assetKey(url: string) {
  // Request.url may already have normalized dot segments. Inspect the path it exposes
  // without asking URL to normalize it again. Bun can expose origin-form for a hostless request.
  const path = /^(?:https?:\/\/[^/?#\\]+)?(\/[^?#]*)/.exec(url)?.[1];
  if (!path) return null;
  try {
    const segments = path.slice(1).split("/").map(decodeURIComponent);
    return segments.every(safeSegment) ? segments.join("/") : null;
  } catch {
    return null;
  }
}

function isExcludedFile(name: string, hidden: boolean) {
  return hidden || name.endsWith(".map") || controls.has(name);
}

function assertRegular(stat: ReturnType<typeof lstatSync>) {
  if (!stat?.isFile() || stat.nlink !== 1) throw new Error("Unsafe client asset entry");
}

function inventory(root: string) {
  const assets = new Map<string, Asset>();
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  function visit(dir: string, prefix: string, hidden: boolean) {
    for (const entry of readdirSync(dir, { encoding: "buffer" })) {
      const name = utf8.decode(entry);
      if (!safeSegment(name)) throw new Error("Unsafe client asset name");
      const key = prefix + name;
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (!prefix && reserved.has(name)) throw new Error("Reserved client asset path");
      const excluded = hidden || name.startsWith(".");
      if (stat.isDirectory()) {
        visit(path, key + "/", excluded);
        continue;
      }
      assertRegular(stat);
      if (isExcludedFile(name, excluded)) continue;
      assets.set(key, { path, size: stat.size, type: assetType(key) });
    }
  }

  visit(root, "", false);
  return assets;
}

function assetType(key: string) {
  const type = publicTypes.get(key) ?? (key.startsWith("assets/") && chunkTypes.get(extname(key)));
  if (!type) throw new Error("Unexpected client asset");
  return type;
}

function streamAsset(fd: number, size: number, signal: AbortSignal) {
  let remaining = size;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", close);
    closeSync(fd);
  }
  signal.addEventListener("abort", close, { once: true });

  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (signal.aborted) {
          controller.error("Client asset read aborted");
          return;
        }
        try {
          const bytes = new Uint8Array(Math.min(remaining, 64 * 1024));
          const count = readSync(fd, bytes);
          if (!count) throw new Error("Client asset ended early");
          remaining -= count;
          controller.enqueue(bytes.subarray(0, count));
        } catch {
          close();
          controller.error("Client asset read failed");
          return;
        }
        if (!remaining) {
          close();
          controller.close();
        }
      },
      cancel: close,
    },
    { highWaterMark: 0 },
  );
}

function serveAsset(asset: Asset, request: Request): Response {
  const head = request.method === "HEAD";
  let fd: number | undefined;
  try {
    fd = openSync(asset.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== asset.size || request.signal.aborted) {
      throw new Error("Client asset unavailable");
    }
    const headers = {
      "Cache-Control": "no-cache",
      "Content-Length": String(asset.size),
      "Content-Type": asset.type,
    };
    if (head || !asset.size) return new Response(null, { headers });

    // A plain stream leaves conditional and range handling to this lookup's contract.
    const response = new Response(streamAsset(fd, asset.size, request.signal), { headers });
    fd = undefined;
    return response;
  } catch {
    return new Response(head ? null : "Client asset unavailable", {
      status: 500,
      headers: { "Cache-Control": "no-store" },
    });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Open a verified, isolated client build directory that stays immutable for the process lifetime. */
export function openClientAssets(clientRoot: string): (request: Request) => Response | null {
  if (!isAbsolute(clientRoot)) throw new Error("Client asset root must be absolute");
  const root = resolve(clientRoot);
  let assets: Map<string, Asset> | undefined;
  try {
    if (!lstatSync(root).isDirectory() || realpathSync(clientRoot) !== root) {
      throw new Error("Invalid client asset directory");
    }
    assets = inventory(root);
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error;
  }
  if (!assets) throw new Error("Cannot read client asset tree");
  if (!assets.size) throw new Error("Client asset tree is empty");

  return (request) => {
    if (request.method !== "GET" && request.method !== "HEAD") return null;
    const key = assetKey(request.url);
    const asset = key === null ? undefined : assets.get(key);
    return asset ? serveAsset(asset, request) : null;
  };
}
