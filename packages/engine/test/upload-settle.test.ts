import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { newUploadProgress, uploadSnapshots } from "../src/upload.ts";
import { MAX_BATCH } from "../src/upload-batch.ts";
import { type Call, askedOf, asksUnchanged, batchedOf, fakeServer, metaOf } from "./fake-server.ts";
import { PNG_HEAD, cleanup, entry, gitOpts, repo, snapshotDir } from "./upload-fixtures.ts";

afterAll(cleanup);

/**
 * An upload first sends every shot by hash with `onlyUnchanged`; the server stores the ones that are
 * their baselines over again, and nothing more is sent for those.
 */

const names = (count: number) => Array.from({ length: count }, (_, i) => `shot-${i}`);

const pathOf = (c: Call) => `${c.method} ${new URL(c.url).pathname.replace("/api/v1/", "")}`;
const ends = (calls: Call[], path: string) => calls.filter((c) => c.url.endsWith(path));
const settles = (calls: Call[]) => calls.filter(asksUnchanged);

const keysOf = (c: Call): unknown[] => {
  const keys: unknown = Reflect.get(Object(c.body), "keys");
  return Array.isArray(keys) ? keys : [];
};

/** A project that diffs on the server, with no baseline for any shot it is asked about. */
const opens = (c: Call) => {
  if (c.method === "POST" && c.url.endsWith("/builds"))
    return Response.json(
      { id: "b1", diffLocation: "server", settlesUnchanged: true },
      { status: 201 },
    );
  if (!c.url.endsWith("/baselines")) return undefined;
  const none = { baseline: null, carry: null, accepted: null };
  const baselines = keysOf(c).map((key) => ({ key, ...none }));
  return Response.json({ api_version: 1, diff_location: "server", baselines });
};

/** As `opens`, from a server of before `settlesUnchanged`. */
const opensOld = (c: Call) =>
  c.url.endsWith("/builds") ? Response.json({ id: "b1", diffLocation: "server" }) : opens(c);

/** As `opens`, but the baselines are refused. */
const refuses = (c: Call) =>
  c.url.endsWith("/baselines") ? Response.json({ error: "no" }, { status: 403 }) : opens(c);

async function upload(
  dir: string,
  server: ReturnType<typeof fakeServer>,
  progress = newUploadProgress(),
) {
  const { dir: cwd } = await repo(1, 1);
  const done = await uploadSnapshots(
    { dir, server: "https://ps.example", token: "psci_t", git: gitOpts(cwd) },
    { fetch: server.fetch, env: {}, progress },
  );
  return { done, calls: server.calls };
}

test("shots that are all unchanged take one request between the open and the finalise", async () => {
  const dir = await snapshotDir(names(3).map((n) => entry(n)));
  const { done, calls } = await upload(
    dir,
    fakeServer(opens, { batch: true, unchanged: () => true }),
  );
  expect(calls.map(pathOf)).toEqual([
    "POST builds",
    "POST builds/b1/snapshots/batch",
    "POST builds/b1/finalize",
  ]);
  expect(calls.at(-1)?.body).toMatchObject({ snapshots: 3 });
  expect(done.snapshots).toBe(3);
});

test("only the shots the server did not settle are asked about, measured and sent", async () => {
  const all = names(MAX_BATCH + 2);
  const entries = all.map((n) => entry(n));
  const dir = await snapshotDir(entries);
  // Each its own bytes, so a hash names its shot.
  await Promise.all(
    entries.map((e, i) =>
      Bun.write(join(dir, e.file), new Uint8Array([...PNG_HEAD.slice(0, 8), i & 255, i >> 8])),
    ),
  );
  const changed = new Set([all[0], all.at(-1)]);
  const unchanged = (m: { name: string }) => !changed.has(m.name);
  const { calls } = await upload(dir, fakeServer(opens, { batch: true, unchanged }));
  expect(settles(calls).map((c) => batchedOf(c).length)).toEqual([MAX_BATCH, 2]);
  expect(ends(calls, "/baselines").map((c) => keysOf(c).length)).toEqual([2]);
  expect(ends(calls, "/known").map((c) => askedOf(c).length)).toEqual([2]);
  const puts = calls.filter((c) => c.method === "PUT");
  expect(new Set(puts.map((c) => metaOf(c.body).name))).toEqual(changed);
  expect(puts).toHaveLength(2);
  expect(calls.at(-1)?.body).toMatchObject({ snapshots: all.length });
}, 60_000);

test("a server whose open reply does not offer it is never sent the request", async () => {
  const dir = await snapshotDir(names(2).map((n) => entry(n)));
  const { calls } = await upload(dir, fakeServer(opensOld, { batch: true }));
  expect(settles(calls)).toHaveLength(0);
  expect(calls.filter((c) => c.method === "PUT")).toHaveLength(2);
});

test("settled shots count as sent when the upload fails after them", async () => {
  const dir = await snapshotDir(names(3).map((n) => entry(n)));
  const progress = newUploadProgress();
  const server = fakeServer(refuses, {
    batch: true,
    unchanged: (m) => m.name !== "shot-2",
  });
  await expect(upload(dir, server, progress)).rejects.toThrow(/fetch baselines/);
  expect(progress).toMatchObject({ measured: 2, sent: 2, total: 3 });
});

test("a shot with a metrics file is not among the shots asked about", async () => {
  const metrics = "home/desktop.metrics.json";
  const dir = await snapshotDir([entry("home", "desktop", { metrics }), entry("pricing")]);
  const parts = { button: { box: { x: 0, y: 0, w: 96, h: 40 } } };
  await Bun.write(join(dir, metrics), JSON.stringify({ version: "1.0", root: "button", parts }));
  const { calls } = await upload(dir, fakeServer(opens, { batch: true, unchanged: () => true }));
  expect(settles(calls).flatMap((c) => batchedOf(c).map((m) => m.name))).toEqual(["pricing"]);
  const puts = calls.filter((c) => c.method === "PUT");
  expect(puts.map((c) => metaOf(c.body).name)).toEqual(["home"]);
});
