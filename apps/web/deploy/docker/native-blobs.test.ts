import fs from "node:fs";
import { join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { test, expect } from "vitest";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { planOrphans } from "../../src/db/orphans";
import { orgBlobs, orgSweepBlobs, wholeOrgBlobs, sizeAlertMarks } from "../../src/storage/blobs";
import { bytes, scratch, text, type fixture } from "./blob-fixture";

test("scoped byte bodies retain exact metadata and support fresh bucket reads", () =>
  scratch(async (f) => {
    const { raw, close } = f.open("create", { now: () => 987 });
    expect(Object.keys(raw).toSorted()).toEqual(["get", "has", "list", "listPage"]);
    const org = orgBlobs(raw, "a");
    expect(await org.has("missing")).toBe(false);
    expect(await org.get("missing")).toBeNull();
    const cases: [string, ArrayBuffer][] = [
      ["text/plain", bytes("")],
      ["image/png", new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer],
      ["application/octet-stream", new Uint8Array([0, 255]).buffer],
      ["application/json", bytes("{}")],
      ["application/gzip", Uint8Array.from(Bun.gzipSync(bytes("zip"))).buffer],
    ];
    await Promise.all(
      cases.map(async ([type, data]) => {
        const key = type.split("/").join(".");
        await org.put(key, data, type);
        const full = "orgs/a/" + key;
        expect(await raw.has(full)).toBe(true);
        expect(await new Response(await raw.get(full)).arrayBuffer()).toEqual(data);
        expect(await new Response(await org.get(key)).arrayBuffer()).toEqual(data);
        expect(
          f.catalog((db) =>
            db.query("SELECT type,size,uploaded FROM objects WHERE key=?").get(full),
          ),
        ).toEqual({ type, size: data.byteLength, uploaded: 987 });
      }),
    );
    await close();
    expect(await text(f.open("existing").org.get("application.json"))).toBe("{}");
  }));

test("literal directories, isolated roots and whole-org purge", () =>
  scratch(async (f) => {
    const { raw, org, close } = f.open();
    const second = f.open("create", { root: join(f.base, "another") });
    const marks = sizeAlertMarks(raw);
    await marks.mark("2026-12-30");
    await Promise.all(
      ["a", "a_", "ab", "A"].map(async (name) => {
        await orgBlobs(raw, name).put("images/hash.png", bytes(name), "image/png");
      }),
    );
    await Promise.all(
      ["builds/b/x/y", "builds/b2/x", "builds/b_/x", "builds/B/x", "builds/b/Z"].map(
        async (key) => {
          await org.put(key, bytes("x"), "text/plain");
        },
      ),
    );
    expect(await second.org.has("images/hash.png")).toBe(false);
    expect((await org.list("builds/b")).map((b) => b.key)).toEqual(["builds/b/Z", "builds/b/x/y"]);
    expect((await org.list("builds/b_")).map((b) => b.key)).toEqual(["builds/b_/x"]);
    await Promise.all(
      ["", "..", ".", "a/b", "x\\y"].map(async (bad) => {
        expect(() => orgSweepBlobs(raw, bad)).toThrow("unsafe");
        await expect(marks.mark(bad)).rejects.toThrow("Invalid");
        await expect(marks.sent(bad)).rejects.toThrow("Invalid");
      }),
    );
    expect(() => org.get("../x")).toThrow("unsafe");
    const all = wholeOrgBlobs(raw, "a");
    const keys = (await all.list()).map((b) => b.key);
    expect(keys).toHaveLength(6);
    await expect(all.deleteMany([...keys, "orgs/ab/images/hash.png"])).rejects.toThrow(
      "not a blob",
    );
    expect(await all.list()).toHaveLength(6);
    const mutable = keys.slice();
    const purging = all.deleteMany(mutable);
    mutable.push("orgs/ab/images/hash.png");
    await purging;
    await all.deleteMany(keys);
    await close();
    const next = f.open("existing");
    expect(await wholeOrgBlobs(next.raw, "a").list()).toEqual([]);
    await Promise.all(
      ["a_", "ab", "A"].map(async (name) => {
        expect(await text(next.raw.get("orgs/" + name + "/images/hash.png"))).toBe(name);
      }),
    );
    expect(await sizeAlertMarks(next.raw).sent("2026-12-30")).toBe(true);
  }));

function seed(f: ReturnType<typeof fixture>, count: number) {
  const dir = f.dir();
  const digest = createHash("sha256").update("x").digest("hex");
  f.catalog((db) => {
    const insert = db.query("INSERT INTO objects VALUES(?,?,1,?,'text/plain',123)");
    db.transaction(() => {
      for (let i = 0; i < count; i++) {
        const id = randomUUID();
        fs.writeFileSync(join(dir, id), "x", { mode: 0o600, flag: "wx" });
        insert.run("orgs/a/images/" + String(i).padStart(4, "0"), id, digest);
      }
    })();
  });
}
test("one lookahead and repeated first pages across bounded deletes", () =>
  scratch(async (f) => {
    const { org, raw } = f.open();
    expect(await org.listPage("images")).toEqual({ more: false, blobs: [] });
    seed(f, 1000);
    const first = await org.listPage("images");
    expect(first.more).toBe(false);
    expect(first.blobs).toHaveLength(1000);
    expect(first.blobs[0]).toEqual({ key: "images/0000", size: 1, uploaded: new Date(123) });
    await org.put("images/z", bytes("last"), "text/plain");
    expect(await org.listPage("images")).toEqual({ ...first, more: true });
    const all = wholeOrgBlobs(raw, "a");
    expect(await all.list()).toHaveLength(1001);
    const page = await all.listPage();
    expect(page.more).toBe(true);
    await all.deleteMany(page.blobs.map((b) => b.key));
    expect(await org.listPage("images")).toMatchObject({
      more: false,
      blobs: [{ key: "images/z", size: 4 }],
    });
    await org.deleteMany(["images/z", "images/z", "images/absent"]);
    await org.deleteMany([]);
    expect(await all.list()).toHaveLength(0);
    seed(f, 1002);
    await org.deleteMany((await org.list("images")).map((b) => b.key));
    expect(f.files()).toEqual([]);
  }));

test("orphan grace uses durable publication time including dedup and overwrite", () =>
  scratch(async (f) => {
    const now = 200000000;
    let time = now - 86400001;
    const { org, close } = f.open("create", { now: () => time });
    const put = (key: string) => org.put("images/" + key, bytes("x"), "image/png");
    await put("older");
    await put("refresh");
    time++;
    await put("exact");
    time++;
    await put("recent");
    await put("refresh");
    expect(await org.has("images/older")).toBe(true);
    await close();
    const { raw } = f.open("existing");
    expect(
      (await raw.list("orgs/a/images")).find((b) => b.key.endsWith("/older"))?.uploaded,
    ).toEqual(new Date(now - 86400001));
    const db = emptyOrg();
    const plan = await planOrphans(db, (id) => orgSweepBlobs(raw, id), { now: new Date(now) });
    expect(plan.orphans.map((b) => b.key)).toEqual(["images/exact", "images/older"]);
  }));

function emptyOrg() {
  return drizzle(
    async (sql) => ({ rows: sql.includes('from "orgs"') ? [["a"]] : [] }),
    async () => [],
  );
}

test("maintenance cannot expose corrupt metadata through either listing", () =>
  scratch(async (f) => {
    const { org, close } = f.open();
    await org.put("images/x", bytes("x"), "image/png");
    await close();
    f.catalog((db) => db.run("UPDATE objects SET size=-1"));
    await expect(f.open("maintenance").org.list("images")).rejects.toThrow("Invalid blob storage");
    await expect(f.open("dry-run").org.listPage("images")).rejects.toThrow("Invalid blob storage");
  }));
