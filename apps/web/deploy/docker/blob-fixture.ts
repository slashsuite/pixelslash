import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { orgSweepBlobs } from "../../src/storage/blobs";
import { openSelfHostBlobs } from "./native-blobs";
import type { Mode } from "./blob-index";

export const bytes = (value: string) => new TextEncoder().encode(value).buffer;
export async function text(body: Promise<ReadableStream | null>) {
  const result = await body;
  return result && new Response(result).text();
}
export function fixture() {
  const base = fs.mkdtempSync(join(tmpdir(), "native-"));
  const root = join(base, "store");
  const handles: ReturnType<typeof openSelfHostBlobs>[] = [];
  function open(
    mode: Mode = "create",
    options: Partial<Parameters<typeof openSelfHostBlobs>[0]> = {},
  ) {
    const handle = openSelfHostBlobs({ root, mode, ...options });
    handles.push(handle);
    return { ...handle, org: orgSweepBlobs(handle.raw, "a") };
  }
  function catalog<T>(work: (db: Database) => T, name = "index") {
    const db = new Database(join(root, name + ".sqlite"), { create: false });
    try {
      return work(db);
    } finally {
      db.close();
    }
  }
  function dir() {
    return join(
      root,
      catalog(
        (db) =>
          db.query<{ token: string }, []>("SELECT token FROM identity").get()?.token ?? "missing",
      ),
    );
  }
  const files = () => fs.readdirSync(dir());
  async function dispose() {
    await Promise.all(handles.map((h) => h.close()));
    fs.rmSync(base, { recursive: true });
  }
  return { root, open, base, catalog, files, dir, dispose };
}
export async function scratch(work: (f: ReturnType<typeof fixture>) => Promise<void>) {
  const f = fixture();
  try {
    await work(f);
  } finally {
    await f.dispose();
  }
}

export function gated() {
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const source = new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c;
        c.enqueue(new Uint8Array(bytes("first")));
      },
      pull() {
        ready();
      },
    },
    { highWaterMark: 0 },
  );
  return { source, started, controller };
}

type Barrier = "staging" | "published" | "replaced" | "deleted" | "serving" | "exclusive";
export async function child(root: string, point: Barrier, work: () => Promise<void>) {
  const proc = Bun.spawn(
    [process.execPath, fileURLToPath(import.meta.url), "synthetic", root, point],
    {
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  try {
    const reader = proc.stdout.getReader();
    try {
      const signal = await reader.read();
      if (new TextDecoder().decode(signal.value) !== "ready")
        throw new Error("Child failed before barrier");
    } finally {
      reader.releaseLock();
    }
    await work();
  } finally {
    proc.kill("SIGKILL");
    await proc.exited;
  }
}
function pause(): never {
  fs.writeSync(1, "ready");
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
async function synthetic(root: string, point: string) {
  if (point === "exclusive") {
    const db = new Database(join(root, "guard.sqlite"), { create: false });
    db.run("BEGIN EXCLUSIVE");
    pause();
  }
  const handle = openSelfHostBlobs({
    root,
    mode: "existing",
    now: () => (point === "published" ? pause() : 123),
  });
  const org = orgSweepBlobs(handle.raw, "a");
  if (point === "serving") pause();
  if (point === "staging") {
    const { source, started } = gated();
    void org.put("x", source, "text/plain");
    await started;
    pause();
  }
  if (point === "deleted" || point === "replaced") {
    const unlink = fs.unlinkSync;
    fs.unlinkSync = (path) => (String(path).endsWith(".part") ? unlink(path) : pause());
  }
  if (point === "deleted") await org.delete("x");
  else await org.put("x", bytes("new"), "text/plain");
  await handle.close();
}
if (import.meta.main && process.argv[2] === "synthetic") {
  const [, , , root, point] = process.argv;
  if (root && point) await synthetic(root, point);
}
