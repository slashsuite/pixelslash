import fs from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { test, expect, vi, afterEach } from "vitest";
import { BlobBusy } from "./blob-index";
import { bytes, child, gated, scratch, text } from "./blob-fixture";

afterEach(() => {
  vi.restoreAllMocks();
});
test("slow staging can publish after delete, with prior readers pinned across unlink", () =>
  scratch(async (f) => {
    const { org } = f.open();
    await org.put("x", bytes("old"), "text/plain");
    const held = await org.get("x");
    const { source, started, controller } = gated();
    const pending = org.put("x", source, "text/plain");
    await started;
    const partial = f.files().find((name) => name.endsWith(".part"));
    expect(fs.readFileSync(join(f.dir(), partial!), "utf8")).toBe("first");
    expect(await text(org.get("x"))).toBe("old");
    expect(() => f.open("existing")).toThrow(BlobBusy);
    await org.delete("x");
    expect(await org.has("x")).toBe(false);
    controller.enqueue(new Uint8Array(bytes("last")));
    controller.close();
    await pending;
    expect(source.locked).toBe(false);
    expect(await text(org.get("x"))).toBe("firstlast");
    const current = await org.get("x");
    await org.put("x", bytes("replacement"), "text/plain");
    await org.delete("x");
    expect(await new Response(held).text()).toBe("old");
    expect(await new Response(current).text()).toBe("firstlast");
    expect(await org.get("x")).toBeNull();
  }));

test("close cancels stalled writes and unread descriptors without waiting for upstream", () =>
  scratch(async (f) => {
    const { org, close } = f.open();
    await org.put("x", bytes("old"), "text/plain");
    await (await org.get("x"))?.cancel();
    const unread = await org.get("x");
    const cancel = vi.fn(() => new Promise<void>(() => undefined));
    let ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const body = new ReadableStream(
      {
        pull() {
          ready();
          return new Promise<void>(() => undefined);
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const write = org.put("x", body, "text/plain");
    await started;
    const closing = close();
    expect(close()).toBe(closing);
    await expect(org.delete("x")).rejects.toThrow("closed");
    await expect(write).rejects.toThrow("closed");
    await closing;
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
    await expect(unread?.getReader().read()).rejects.toThrow("closed");
    await expect(org.has("x")).rejects.toThrow("closed");
    expect(await text(f.open("existing").org.get("x"))).toBe("old");
  }));

test("online maintenance and read-only attachment with an independent server", () =>
  scratch(async (f) => {
    const { org, close } = f.open();
    await org.put("x", bytes("old"), "text/plain");
    await close();
    await child(f.root, "staging", async () => {
      expect(() => f.open("existing")).toThrow(BlobBusy);
      const before = f.files();
      const dry = f.open("dry-run");
      expect(await text(dry.org.get("x"))).toBe("old");
      await expect(dry.org.put("x", bytes("bad"), "text/plain")).rejects.toThrow("Read-only");
      await expect(dry.org.delete("x")).rejects.toThrow("Read-only");
      expect(f.files()).toEqual(before);
      const apply = f.open("maintenance");
      await apply.org.delete("x");
      expect(await dry.org.has("x")).toBe(false);
      await apply.org.put("x", bytes("online"), "text/plain");
      expect(await text(dry.org.get("x"))).toBe("online");
    });
    expect(await text(f.open("existing").org.get("x"))).toBe("online");
    expect(f.files()).toHaveLength(1);
  }));

test("exclusive guard contention releases partial connections", () =>
  scratch(async (f) => {
    const { org } = f.open();
    await child(f.root, "exclusive", async () => {
      expect(() => f.open("maintenance")).toThrow(BlobBusy);
      expect(() => f.open("existing")).toThrow(BlobBusy);
      await expect(org.has("x")).rejects.toThrow(BlobBusy);
    });
    expect(await f.open("existing").org.has("x")).toBe(false);
  }));

test("reader blocking commit forces rollback before retry without another source read", () =>
  scratch(async (f) => {
    const { org } = f.open();
    const lock = new Database(join(f.root, "index.sqlite"), { create: false });
    try {
      lock.run("BEGIN");
      lock.query("SELECT * FROM objects").all();
      const wait = vi.spyOn(Bun, "sleep").mockImplementationOnce(async () => {
        lock.run("ROLLBACK");
      });
      const { source, controller } = gated();
      controller.close();
      await org.put("x", source, "text/plain");
      expect(wait).toHaveBeenCalledExactlyOnceWith(25);
      expect(await text(org.get("x"))).toBe("first");
      lock.run("BEGIN");
      lock.query("SELECT * FROM objects").all();
      wait.mockClear().mockResolvedValue(undefined);
      await expect(org.put("x", bytes("lost"), "text/plain")).rejects.toThrow(BlobBusy);
      expect(wait.mock.calls).toEqual([[25], [50], [100], [200]]);
      expect(f.files()).toHaveLength(1);
      lock.run("ROLLBACK");
      expect(await text(org.get("x"))).toBe("first");
    } finally {
      lock.close();
    }
  }));

test("maintenance yields immediately and close stops queued retries", () =>
  scratch(async (f) => {
    const server = f.open();
    const apply = f.open("maintenance");
    const lock = new Database(join(f.root, "index.sqlite"), { create: false });
    try {
      lock.run("BEGIN IMMEDIATE");
      const wait = vi.spyOn(Bun, "sleep").mockImplementation(async () => {
        void server.close();
      });
      await expect(apply.org.delete("x")).rejects.toThrow(BlobBusy);
      expect(wait).not.toHaveBeenCalled();
      await expect(server.org.put("x", bytes("bad"), "text/plain")).rejects.toThrow("closed");
      await server.close();
      lock.run("ROLLBACK");
      expect(await apply.org.has("x")).toBe(false);
      expect(f.files()).toEqual([]);
    } finally {
      lock.close();
    }
  }));

test("attachment inspects transient journal entries only once", () =>
  scratch(async (f) => {
    await f.open().close();
    const journal = join(f.root, "index.sqlite-journal");
    fs.writeFileSync(journal, "", { mode: 0o600 });
    const calls = vi.spyOn(fs, "lstatSync");
    const maintenance = f.open("maintenance");
    expect(calls.mock.calls.filter(([path]) => path === journal)).toHaveLength(1);
    expect(await maintenance.org.has("x")).toBe(false);
  }));
