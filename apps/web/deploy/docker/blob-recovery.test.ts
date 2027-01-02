import * as index from "./blob-index";
import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { test, expect, vi, afterEach } from "vitest";
import { bytes, child, gated, scratch, text } from "./blob-fixture";

afterEach(() => {
  vi.restoreAllMocks();
});
test.each([
  ["staging", "old", 42],
  ["published", "old", 42],
  ["replaced", "new", 123],
  ["deleted", null, null],
] satisfies ["staging" | "published" | "replaced" | "deleted", string | null, number | null][])(
  "SIGKILL at %s leaves only committed bytes",
  async (point, expected, uploaded) =>
    scratch(async (f) => {
      const first = f.open("create", { now: () => 42 });
      await first.org.put("x", bytes("old"), "text/plain");
      await first.close();
      await child(f.root, point, async () => {
        expect(() => f.open("existing")).toThrow("busy");
      });
      async function reopen() {
        const next = f.open("existing");
        expect(await text(next.org.get("x"))).toBe(expected);
        expect(f.catalog((db) => db.query("SELECT uploaded FROM objects").get())).toEqual(
          metadata(uploaded),
        );
        expect(f.files()).toHaveLength(Number(expected !== null));
        await next.close();
      }
      await reopen();
      await reopen();
    }),
);

test.each(["missing", "truncated", "symlink", "id"])(
  "refuses %s before cleaning garbage",
  (problem) =>
    scratch(async (f) => {
      const { org, close } = f.open();
      await org.put("x", bytes("abc"), "text/plain");
      const path = join(f.dir(), f.files()[0]!);
      const sentinel = join(f.base, "outside");
      fs.writeFileSync(sentinel, "abc", { mode: 0o600 });
      const garbage = join(f.dir(), randomUUID());
      fs.writeFileSync(garbage, "retained", { mode: 0o600 });
      const corrupt: Record<string, () => void> = {
        missing: () => fs.unlinkSync(path),
        truncated: () => fs.truncateSync(path, 1),

        symlink: () => {
          fs.unlinkSync(path);
          fs.symlinkSync(sentinel, path);
        },
        id: () => f.catalog((db) => db.run("UPDATE objects SET id='../../outside'")),
      };
      corrupt[problem]!();
      await expect(org.has("x")).rejects.toThrow("Invalid blob storage");
      await expect(org.get("x")).rejects.toThrow("Invalid blob storage");
      await close();
      expect(() => f.open("existing")).toThrow("Invalid blob storage");
      expect(fs.readFileSync(garbage, "utf8")).toBe("retained");
      expect(fs.readFileSync(sentinel, "utf8")).toBe("abc");
    }),
);

test("only fresh creation initializes and both databases must be recognized", () =>
  scratch(async (f) => {
    for (const mode of ["existing", "maintenance", "dry-run"] satisfies (
      | "existing"
      | "maintenance"
      | "dry-run"
    )[]) {
      expect(() => f.open(mode)).toThrow("Invalid blob storage");
      expect(fs.existsSync(f.root)).toBe(false);
    }
    await f.open().close();
    expect(() => f.open()).toThrow("EEXIST");
    f.catalog((db) => db.run("PRAGMA user_version=2"));
    expect(() => f.open("existing")).toThrow("Invalid blob storage");
    expect(() => f.open("maintenance")).toThrow("Invalid blob storage");
    f.catalog((db) => db.run("PRAGMA user_version=1"));
    fs.unlinkSync(join(f.root, "guard.sqlite"));
    expect(() => f.open("existing")).toThrow("Invalid blob storage");
    expect(fs.existsSync(join(f.root, "guard.sqlite"))).toBe(false);
  }));

test("mid-source failure and failed file sync preserve prior bytes", () =>
  scratch(async (f) => {
    const { org } = f.open();
    await org.put("x", bytes("old"), "text/plain");
    const { source, started, controller } = gated();
    const pending = org.put("x", source, "text/plain");
    await started;
    controller.error(new Error("source"));
    await expect(pending).rejects.toThrow("source");
    expect(source.locked).toBe(false);
    vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => {
      throw new Error("sync");
    });
    await expect(org.put("x", bytes("bad"), "text/plain")).rejects.toThrow("sync");
    expect(f.files()).toHaveLength(1);
    expect(await text(org.get("x"))).toBe("old");
  }));

test("short writes complete and sink failure cancels upstream", () =>
  scratch(async (f) => {
    const { org } = f.open();
    const original = fs.writeSync;
    const writes = vi.spyOn(fs, "writeSync").mockImplementationOnce((fd) => original(fd, "a"));
    await org.put("x", bytes("abc"), "text/plain");
    expect(await text(org.get("x"))).toBe("abc");
    const cancel = vi.fn();
    const source = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(2));
      },
      cancel,
    });
    writes.mockImplementationOnce(() => 0);
    await expect(org.put("x", source, "text/plain")).rejects.toThrow("Invalid blob storage");
    expect(cancel).toHaveBeenCalledOnce();
    expect(source.locked).toBe(false);
    expect(f.files()).toHaveLength(1);
  }));

test("durable file and directory precede mapping, cleanup sees committed state", () =>
  scratch(async (f) => {
    const events: string[] = [];
    const diagnostic = vi.fn(() => {
      throw new Error("sensitive");
    });
    const { org, close } = f.open("create", {
      diagnostic,
      now: () => {
        events.push("index");
        return 5;
      },
    });
    await org.put("x", bytes("old"), "text/plain");
    events.length = 0;
    intercept(events);
    await org.put("x", bytes("replacement"), "text/plain");
    expect(events).toEqual(["file", "directory", "index", "cleanup"]);
    expect(await text(org.get("x"))).toBe("replacement");
    await org.delete("x");
    expect(await org.has("x")).toBe(false);
    expect(diagnostic.mock.calls).toEqual([
      [{ code: "cleanup-deferred", operation: "put" }],
      [{ code: "cleanup-deferred", operation: "delete" }],
    ]);
    await close();
    vi.restoreAllMocks();
    expect(f.files()).toHaveLength(2);
    fs.writeFileSync(join(f.dir(), "foreign"), "ok");
    f.open("existing");
    expect(f.files()).toEqual(["foreign"]);
  }));

test("streamed recovery and reads verify every block", () =>
  scratch(async (f) => {
    const { org, close } = f.open();
    const chunk = new Uint8Array(65536).fill(9);
    const digest = createHash("sha256");
    const body = new ReadableStream({
      start(c) {
        for (let i = 0; i < 16; i++) {
          digest.update(chunk);
          c.enqueue(chunk);
        }
        c.close();
      },
    });
    await org.put("x", body, "application/octet-stream");
    await close();
    const start = performance.now();
    const next = f.open("existing");
    const elapsed = performance.now() - start;
    const hash = createHash("sha256");
    let count = 0;
    await (await next.org.get("x"))!.pipeTo(
      new WritableStream<Uint8Array>({
        write(part) {
          hash.update(part);
          count += part.byteLength;
        },
      }),
    );
    expect(hash.digest("hex")).toBe(digest.digest("hex"));
    expect(count).toBe(1048576);

    process.stdout.write(
      JSON.stringify({ files: f.files().length, bytes: count, elapsedMs: elapsed }) + "\n",
    );
  }));

test("same-length corruption errors at EOF and prevents cleanup", () =>
  scratch(async (f) => {
    const { org, close } = f.open();
    await org.put("x", bytes("abc"), "text/plain");
    const path = join(f.dir(), f.files()[0]!);
    fs.writeFileSync(path, "bad");
    const garbage = join(f.dir(), randomUUID());
    fs.writeFileSync(garbage, "retained", { mode: 0o600 });
    expect(await org.has("x")).toBe(true);
    await expect(text(org.get("x"))).rejects.toThrow("Invalid blob storage");
    await close();
    expect(() => f.open("existing")).toThrow("Invalid blob storage");
    expect(fs.existsSync(garbage)).toBe(true);
    fs.writeFileSync(path, "abc");
    await f.open("existing").close();
    expect(fs.existsSync(garbage)).toBe(false);
  }));

function metadata(uploaded: number | null) {
  return uploaded === null ? null : { uploaded };
}

function intercept(events: string[]) {
  const sync = fs.fsyncSync;
  vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    events.push(fs.fstatSync(fd).isDirectory() ? "directory" : "file");
    sync(fd);
  });
  const unlink = fs.unlinkSync;
  vi.spyOn(fs, "unlinkSync").mockImplementation((path) => {
    if (String(path).endsWith(".part")) return unlink(path);
    events.push("cleanup");
    throw new Error("private path");
  });
}

test("lost commit acknowledgement invalidates the handle without replay or reclamation", () =>
  scratch(async (f) => {
    const { org, close } = f.open();
    await org.put("x", bytes("old"), "text/plain");
    const commit = index.transaction;
    const transactions = vi
      .spyOn(index, "transaction")
      .mockImplementationOnce((db, readonly, work) => {
        commit(db, readonly, work);
        throw new index.Uncertain();
      });
    await expect(org.put("x", bytes("new"), "text/plain")).rejects.toThrow("Unknown");
    await expect(org.has("x")).rejects.toThrow("closed");
    expect(transactions).toHaveBeenCalledOnce();
    await close();
    expect(f.files()).toHaveLength(2);
    expect(await text(f.open("existing").org.get("x"))).toBe("new");
    expect(f.files()).toHaveLength(1);
  }));
test("failed catalog write rolls back without losing the prior mapping", () =>
  scratch(async (f) => {
    const { org } = f.open();
    await org.put("x", bytes("old"), "text/plain");
    f.catalog((db) =>
      db.run(
        "CREATE TRIGGER reject BEFORE UPDATE ON objects BEGIN SELECT RAISE(ABORT,'forced'); END",
      ),
    );
    await expect(org.put("x", bytes("bad"), "text/plain")).rejects.toThrow("forced");
    expect(await text(org.get("x"))).toBe("old");
    expect(f.files()).toHaveLength(1);
  }));

test("recovery distinguishes private interrupted links from foreign UUID names", () =>
  scratch(async (f) => {
    await f.open().close();
    const dir = f.dir();
    const foreign = randomUUID();
    fs.writeFileSync(join(dir, foreign), "keep");
    fs.chmodSync(join(dir, foreign), 0o644);
    const abandoned = join(dir, randomUUID());
    fs.writeFileSync(abandoned, "payload", { mode: 0o600 });
    fs.linkSync(abandoned, abandoned + ".part");
    await f.open("existing").close();
    expect(f.files()).toEqual([foreign]);
  }));
