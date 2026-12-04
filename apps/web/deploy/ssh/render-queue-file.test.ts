import * as fs from "node:fs";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { type SaveFs, fileStore, writeDurably } from "./render-worker";

describe("the queue's file", () => {
  test("is written whole, mode 600, read back as written, and a file it did not write is an empty queue", () => {
    const dir = mkdtempSync(join(tmpdir(), "render-queue-"));
    try {
      const path = join(dir, "queue.json");
      const warnings: string[] = [];
      const store = fileStore(path, (l) => warnings.push(l));
      expect(store.load()).toEqual([]);
      const jobs = [{ buildId: "a", token: "psr_a.x", starts: 1 }];
      store.save(jobs);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(jobs);
      expect(fileStore(path, () => {}).load()).toEqual(jobs);
      expect(warnings).toEqual([]);

      for (const junk of ["{not json", '[{"buildId":"a"}]', '{"buildId":"a"}']) {
        writeFileSync(path, junk);
        expect(store.load()).toEqual([]);
      }
      expect(warnings).toHaveLength(3);
      expect(warnings[0]).toContain("starting with an empty queue");

      // A save that cannot be written is warned of; the worker goes on.
      fileStore(join(dir, "missing", "queue.json"), (l) => warnings.push(l)).save(jobs);
      expect(warnings.at(-1)).toContain("was not saved");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** The real file calls, each recorded by name (and the path it opened) before it runs. */
function recordingFs(fail?: "write") {
  const calls: string[] = [];
  const fds = new Map<number, string>();
  const rec: SaveFs = {
    openSync: (p, flags, mode) => {
      const fd = fs.openSync(p, flags, mode);
      fds.set(fd, p);
      calls.push(`open ${p}`);
      return fd;
    },
    writeSync: (fd, text) => {
      calls.push(`write ${fds.get(fd)}`);
      if (fail === "write") throw new Error("disk full");
      return fs.writeSync(fd, text);
    },
    fsyncSync: (fd) => {
      calls.push(`fsync ${fds.get(fd)}`);
      fs.fsyncSync(fd);
    },
    closeSync: (fd) => {
      calls.push(`close ${fds.get(fd)}`);
      fs.closeSync(fd);
    },
    renameSync: (from, to) => {
      calls.push(`rename ${from} ${to}`);
      fs.renameSync(from, to);
    },
    rmSync: (p, opts) => {
      calls.push(`rm ${p}`);
      fs.rmSync(p, opts);
    },
  };
  return { calls, rec };
}

describe("a durable save", () => {
  test("flushes the file before the rename, then the directory, and keeps mode 600", () => {
    const dir = mkdtempSync(join(tmpdir(), "render-queue-"));
    try {
      const path = join(dir, "queue.json");
      const next = `${path}.next`;
      // A save killed before its rename left this beside it, with a wider mode.
      writeFileSync(next, "half", { mode: 0o644 });
      const { calls, rec } = recordingFs();
      const jobs = [{ buildId: "a", token: "psr_a.x", starts: 0 }];
      fileStore(path, () => {}, rec).save(jobs);
      expect(calls).toEqual([
        `rm ${next}`,
        `open ${next}`,
        `write ${next}`,
        `fsync ${next}`,
        `close ${next}`,
        `rename ${next} ${path}`,
        `open ${dir}`,
        `fsync ${dir}`,
        `close ${dir}`,
      ]);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(jobs);
      expect(fs.existsSync(next)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a write that fails leaves the last queue whole and nothing beside it", () => {
    const dir = mkdtempSync(join(tmpdir(), "render-queue-"));
    try {
      const path = join(dir, "queue.json");
      writeFileSync(path, "[]", { mode: 0o600 });
      const { calls, rec } = recordingFs("write");
      expect(() => writeDurably(path, "[1]", rec)).toThrow("disk full");
      expect(calls.some((c) => c.startsWith("rename"))).toBe(false);
      expect(readFileSync(path, "utf8")).toBe("[]");
      expect(fs.existsSync(`${path}.next`)).toBe(false);
      const warnings: string[] = [];
      fileStore(path, (l) => warnings.push(l), rec).save([]);
      expect(warnings[0]).toContain("was not saved");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
