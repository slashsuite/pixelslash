import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { assert, expect, onTestFinished, test, vi } from "vitest";
import { ensureOrg } from "#/db/orgs";
import { members, orgs, users } from "#/db/schema";
import { createSession, sessionUser, signInGithubUser } from "#/db/users";
import { openSelfHostDatabase } from "./sqlite";

function directory() {
  const dir = mkdtempSync(join(tmpdir(), "sqlite-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function open(path: string) {
  const store = openSelfHostDatabase(path);
  onTestFinished(store.close);
  return store;
}

function fixture() {
  const path = join(directory(), "db");
  using setup = new Database(path);
  // Avoid a disk flush per migration statement on this disposable setup connection.
  setup.exec("PRAGMA synchronous=OFF; PRAGMA foreign_keys=ON");
  const migrations = join(import.meta.dirname, "../../drizzle");
  for (const file of readdirSync(migrations)
    .filter((f) => f.endsWith(".sql"))
    .toSorted()) {
    for (const statement of readFileSync(join(migrations, file), "utf8").split(
      "--> statement-breakpoint",
    ))
      setup.exec(statement);
  }
  return { path, ...open(path) };
}

const profile = { githubId: 123, login: "octocat", name: null, avatarUrl: null };

test("persists repository state and logical size across reopen, isolated by file", async () => {
  const first = fixture();
  const user = await signInGithubUser(first.db, profile);
  const org = await ensureOrg(first.db, user.id, "Example");
  expect(org).toMatchObject({ created: true });
  const token = await createSession(first.db, user.id);
  const size = await first.databaseBytes();
  assert.isTrue(size.ok);
  expect(size.value).toBeGreaterThan(0);
  first.close();
  expect(await first.databaseBytes()).toMatchObject({ ok: false });
  await expect(first.db.select().from(users)).rejects.toMatchObject({
    cause: { message: "SQLite database is closed" },
  });
  const reopened = open(first.path);
  expect(await reopened.databaseBytes()).toEqual(size);
  expect(await sessionUser(reopened.db, token)).toEqual(user);
  expect(await ensureOrg(reopened.db, user.id, "Example")).toEqual({ ...org, created: false });
  expect(await reopened.db.select().from(members)).toMatchObject([
    { userId: user.id, orgId: org?.id, role: "owner" },
  ]);
  const other = fixture();
  expect(await sessionUser(other.db, token)).toBeNull();
  expect(await other.db.select().from(orgs)).toEqual([]);
});

test("preserves positional values, duplicate names and returning rows", async () => {
  const { db } = fixture();
  const bytes = new Uint8Array([0, 255, 42]);
  const text = "it's a ? '";
  await db.run(sql`create table sample(a,b,c,d)`);
  const result = await db.all(
    sql`insert into sample values(${null},${text},${1.25},${bytes}) returning *`,
  );
  expect(result).toEqual([[null, text, 1.25, bytes]]);
  expect(await db.values(sql`select 1 x, 2 x`)).toEqual([[1, 2]]);
  expect(await db.all(sql`select * from sample where b=${text}`)).toEqual(result);
  expect(await db.all(sql`select * from sample where b=${"missing"}`)).toEqual([]);
});

test("maps missing and present get rows directly and in an ordered batch", async () => {
  const { db } = fixture();
  expect(await db.select().from(orgs).get()).toBeUndefined();
  const read = sql`select id,name from orgs`;
  expect(await db.get(read)).toBeUndefined();
  const row = { id: "id", name: "org" };
  const results = await db.batch([
    db.get(read),
    db.insert(orgs).values(row).returning({ id: orgs.id }),
    db.get(read),
    db.all(read),
  ]);
  expect(results).toEqual([undefined, [{ id: "id" }], ["id", "org"], [["id", "org"]]]);
  expect(await db.get(read)).toEqual(["id", "org"]);
  expect(await db.select().from(orgs).get()).toMatchObject(row);
});

function observeWaits() {
  const wait = vi.spyOn(Bun, "sleep").mockResolvedValue(undefined);
  onTestFinished(() => wait.mockRestore());
  return wait;
}

test("rolls back the first write on constraint failure and never retries non-busy errors", async () => {
  const { db } = fixture();
  const wait = observeWaits();
  const insert = () => db.insert(orgs).values({ id: "same", name: "test" });
  await expect(db.batch([insert(), insert()])).rejects.toMatchObject({
    code: "SQLITE_CONSTRAINT_PRIMARYKEY",
  });
  expect(await db.select().from(orgs)).toEqual([]);
  await expect(db.run(sql`invalid syntax`)).rejects.toMatchObject({
    cause: { code: "SQLITE_ERROR" },
  });
  await insert();
  expect(await db.select().from(orgs)).toHaveLength(1);
  expect(wait).not.toHaveBeenCalled();
});

test("rejects interactive transactions and raw transaction control before changes", async () => {
  const { db } = fixture();
  const callback = vi.fn(async () => {
    await db.insert(orgs).values({ id: "1", name: "sealed" });
  });
  await expect(db.transaction(callback)).rejects.toThrow(/unsupported/);
  expect(callback).not.toHaveBeenCalled();
  await expect(db.run(sql`/* comment */ BEGIN`)).rejects.toMatchObject({
    cause: { message: "Transaction control is reserved for batches" },
  });
  await expect(
    db.batch([db.insert(orgs).values({ id: "1", name: "sealed" }), db.run(sql`COMMIT`)]),
  ).rejects.toMatchObject({ message: "Transaction control is reserved for batches" });
  expect(await db.select().from(orgs)).toEqual([]);
  await db.insert(orgs).values({ id: "1", name: "ok" });
});

test("enforces foreign keys on each open and cascades valid deletes", async () => {
  const first = fixture();
  async function check({ db, close }: ReturnType<typeof open>) {
    expect(await db.get(sql`pragma foreign_keys`)).toEqual([1]);
    expect(await db.get(sql`pragma busy_timeout`)).toEqual([0]);
    await expect(
      db.insert(members).values({ userId: "absent", orgId: "absent" }),
    ).rejects.toMatchObject({ cause: { code: "SQLITE_CONSTRAINT_FOREIGNKEY" } });
    const user = await signInGithubUser(db, profile);
    await ensureOrg(db, user.id, "Test");
    expect(await db.select().from(members)).toHaveLength(1);
    await db.delete(orgs);
    expect(await db.select().from(members)).toEqual([]);
    close();
  }
  await check(first);
  await check(open(first.path));
});

function locked(lock: string) {
  const path = join(directory(), "db");
  const holder = new Database(path);
  onTestFinished(() => holder.close());
  holder.exec("pragma journal_mode=delete;create table t(id integer)");
  const store = open(path);
  holder.exec(lock);
  return { holder, ...store };
}

test.each([
  ["BEGIN IMMEDIATE", "begin immediate"],
  ["COMMIT", "begin;select * from t"],
])("recovers once after contention at %s", async (_, lock) => {
  const { db, holder } = locked(lock);
  const wait = observeWaits().mockImplementationOnce(async () => {
    holder.exec("rollback");
  });
  const [, , rows] = await db.batch([
    db.run(sql`insert into t values(1)`),
    db.run(sql`insert into t values(2)`),
    db.values(sql`select id from t order by id`),
  ]);
  expect(wait.mock.calls).toEqual([[25]]);
  expect(rows).toEqual([[1], [2]]);
  expect(await db.values(sql`select id from t order by id`)).toEqual(rows);
});

test("bounds busy retries for both statements and batches", async () => {
  const { db, holder } = locked("begin immediate");
  const wait = observeWaits();
  const write = () => db.run(sql`insert into t values(1)`);
  await expect(db.batch([write()])).rejects.toMatchObject({ code: "SQLITE_BUSY", errno: 5 });
  expect(wait.mock.calls).toEqual([[25], [50], [100], [200]]);
  wait.mockClear();
  await expect(write()).rejects.toMatchObject({ cause: { code: "SQLITE_BUSY" } });
  expect(wait.mock.calls).toEqual([[25], [50], [100], [200]]);
  holder.exec("rollback");
  expect(await db.all(sql`select * from t`)).toEqual([]);
});

test("reports unavailable immediately under an exclusive lock", async () => {
  const { databaseBytes } = locked("begin exclusive");
  const wait = observeWaits();
  expect(await databaseBytes()).toMatchObject({ ok: false });
  expect(wait).not.toHaveBeenCalled();
});

test("opens a prepared empty file without changing the journal mode on reopen", async () => {
  const path = join(directory(), "db");
  writeFileSync(path, "");
  const first = open(path);
  await first.db.run(sql`create table t(id)`);
  first.close();
  using setup = new Database(path);
  setup.exec("pragma journal_mode=wal");
  expect(await open(path).db.get(sql`pragma journal_mode`)).toEqual(["wal"]);
});

test("rejects invalid filenames without creating files or directories", () => {
  const dir = directory();
  const path = join(dir, "missing");
  for (const invalid of [
    "",
    " ",
    ":memory:",
    dir,
    path,
    join(path, "db"),
    path + "\0suffix",
    "file:" + path + "?mode=rwc",
    "file::memory:",
  ]) {
    expect(() => open(invalid)).toThrow(/existing SQLite file|ENOENT/);
  }
  expect(existsSync(path)).toBe(false);
  expect(readdirSync(dir)).toEqual([]);
});
