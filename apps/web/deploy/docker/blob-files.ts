import fs from "node:fs";
import { join, dirname, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";

export type Payload = { id: string; size: number; digest: string };
const { O_RDONLY, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK } = fs.constants;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid blob storage");
}
export function pathFor(dir: string, id: string) {
  check(uuid.test(id));
  return join(dir, id);
}
function owned(stat: fs.Stats) {
  return stat.uid === process.getuid?.() && !(stat.mode & 0o077);
}
export function privateFile(stat: fs.Stats) {
  check(owned(stat) && stat.isFile() && stat.nlink === 1);
}
export function privateEntry(path: string, directory = false) {
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  check(stat);
  if (directory) check(owned(stat) && stat.isDirectory());
  else privateFile(stat);
  return stat;
}
export function syncDir(dir: string) {
  const fd = fs.openSync(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
export function prepareRoot(root: string, create: boolean) {
  check(root === resolve(root) && root !== "/" && fs.realpathSync(dirname(root)) === dirname(root));
  if (create) {
    fs.mkdirSync(root, { mode: 0o700 });
    syncDir(dirname(root));
  }
  privateEntry(root, true);
}
function openFile(dir: string, row: Payload) {
  const path = pathFor(dir, row.id);
  const stat = privateEntry(path);
  check(stat.size === row.size);
  const fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const pinned = fs.fstatSync(fd);
    check(pinned.ino === stat.ino && pinned.dev === stat.dev && pinned.size === row.size);
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}
function chunks(fd: number, row: Payload) {
  let size = 0;
  const hash = createHash("sha256");
  return () => {
    const block = new Uint8Array(65536);
    const n = fs.readSync(fd, block, 0, block.length, null);
    if (!n) {
      check(size === row.size && hash.digest("hex") === row.digest);
      return null;
    }
    size += n;
    check(size <= row.size);
    const part = block.subarray(0, n);
    hash.update(part);
    return part;
  };
}
export function verify(dir: string, row: Payload, contents: boolean) {
  const fd = openFile(dir, row);
  try {
    if (contents) {
      const next = chunks(fd, row);
      while (next()) continue;
    }
  } finally {
    fs.closeSync(fd);
  }
}
export type Readers = Set<() => void>;
export function stream(dir: string, row: Payload, readers: Readers) {
  const fd = openFile(dir, row);
  const next = chunks(fd, row);
  let stop: () => void;
  function release() {
    if (readers.delete(stop)) fs.closeSync(fd);
  }
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        stop = () => {
          release();
          controller.error(new Error("Blob store closed"));
        };
        readers.add(stop);
      },
      pull(controller) {
        try {
          const data = next();
          if (data) controller.enqueue(data);
          else {
            release();
            controller.close();
          }
        } catch (error) {
          release();
          throw error;
        }
      },
      cancel: release,
    },
    { highWaterMark: 0 },
  );
}

function sink(fd: number) {
  const hash = createHash("sha256");
  let size = 0;
  return {
    append(data: unknown) {
      check(data instanceof Uint8Array);
      let offset = 0;
      while (offset < data.length) {
        const n = fs.writeSync(fd, data, offset, Math.min(65536, data.length - offset));
        check(n > 0);
        offset += n;
      }
      hash.update(data);
      size += data.length;
      check(Number.isSafeInteger(size));
    },
    finish() {
      check(fs.fstatSync(fd).size === size);
      fs.fsyncSync(fd);
      return { size, digest: hash.digest("hex") };
    },
  };
}
type Input = ArrayBuffer | ReadableStream;
async function* reads(reader: ReadableStreamDefaultReader<unknown>) {
  for (;;) yield reader.read();
}
async function transfer(body: Input, append: (value: unknown) => void, signal: AbortSignal) {
  if (body instanceof ArrayBuffer) {
    append(new Uint8Array(body));
    return;
  }
  const reader = body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for await (const item of reads(reader)) {
      signal.throwIfAborted();
      if (item.done) return;
      append(item.value);
    }
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
export async function stage(dir: string, body: Input, signal: AbortSignal) {
  const id = randomUUID();
  const final = pathFor(dir, id);
  const temp = final + ".part";
  let fd: number;
  try {
    fd = fs.openSync(temp, "wx", 0o600);
  } catch (error) {
    if (!(body instanceof ArrayBuffer)) void body.cancel().catch(() => undefined);
    throw error;
  }
  let published = false;
  try {
    const writer = sink(fd);
    let info;
    try {
      await transfer(body, (value) => writer.append(value), signal);
      signal.throwIfAborted();
      info = writer.finish();
    } finally {
      fs.closeSync(fd);
    }
    // Link is atomic and refuses to replace even a dangling symlink.
    fs.linkSync(temp, final);
    published = true;
    fs.unlinkSync(temp);
    syncDir(dir);
    return { id, ...info };
  } catch (error) {
    fs.rmSync(temp, { force: true });
    if (published) fs.unlinkSync(final);
    syncDir(dir);
    throw error;
  }
}
export function reclaim(dir: string, ids: string[]) {
  const paths = ids.map((id) => pathFor(dir, id));
  for (const path of paths) {
    privateEntry(path);
    fs.unlinkSync(path);
  }
  if (paths.length) syncDir(dir);
}
// A kill between link and unlink leaves exactly the final name and its staging alias.
function disposable(dir: string, name: string, id: string) {
  const stat = fs.lstatSync(join(dir, name));
  if (!stat.isFile() || !owned(stat)) return false;
  if (stat.nlink === 1) return true;
  const other = fs.lstatSync(join(dir, name === id ? id + ".part" : id), { throwIfNoEntry: false });
  return stat.nlink === 2 && other?.ino === stat.ino && other.dev === stat.dev;
}
export function recover(dir: string, referenced: (id: string) => boolean) {
  const entries = fs.opendirSync(dir);
  try {
    for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
      const id = entry.name.replace(/\.part$/, "");
      if (!uuid.test(id) || referenced(id)) continue;
      if (!disposable(dir, entry.name, id)) continue;
      fs.unlinkSync(join(dir, entry.name));
    }
  } finally {
    entries.closeSync();
  }
  syncDir(dir);
}
