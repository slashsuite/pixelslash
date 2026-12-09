import { createHash } from "node:crypto";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterAll, describe, expect, test } from "vitest";
import { type BaselinePick, type PickedShot, measureShot } from "../src/ci-diff.ts";
import type { Shoot } from "../src/snapshot.ts";
import { newUploadProgress, uploadSnapshots } from "../src/upload.ts";
import { type Call, fakeServer, metaOf } from "./fake-server.ts";
import { FP, cleanup, entry, gitOpts, repo, snapshotDir } from "./upload-fixtures.ts";

afterAll(cleanup);

/**
 * A `ci` project's masked match: a shot `unchanged` against its baseline only through an area it
 * does not declare is measured against main's shot as well, and that costs one more fetch only then.
 */

/** A 32x32 white PNG, with an 8px red square at (`at`, 4) for each `at`. */
function png(...at: number[]): Buffer {
  const img = new PNG({ width: 32, height: 32 });
  img.data.fill(255);
  for (const x0 of at)
    for (let y = 4; y < 12; y++)
      for (let x = x0; x < x0 + 8; x++) img.data.set([220, 30, 30, 255], (y * 32 + x) << 2);
  return PNG.sync.write(img);
}

const rightHalf = [{ x: 16, y: 0, width: 16, height: 32 }];

const picked = (id: string, ignore: PickedShot["ignore"] = []): PickedShot => ({
  id,
  image_url: `/images/orgs/o/${id}.png?exp=1&sig=s`,
  fingerprint: FP,
  ignore,
});

/** `measureShot` with white baselines, counting the fetches by id. */
async function measured(shot: { ignore: PickedShot["ignore"] }, bytes: Buffer, pick: BaselinePick) {
  const fetched: string[] = [];
  const results = await measureShot({ diff: {}, ...shot }, bytes, pick, async (p) => {
    fetched.push(p.id);
    return png();
  });
  return { fetched, results: results.map((r) => [r.baselineId, r.status, r.against]) };
}

/** A pick whose baseline is another branch's with an area over the right half, and main's shot. */
const masking: BaselinePick = {
  baseline: picked("b", rightHalf),
  carry: null,
  accepted: null,
  main: picked("m"),
};
const plain: BaselinePick = { ...masking, baseline: picked("b") };
const own = { ignore: rightHalf };
const none = { ignore: [] };

describe("measureShot fetches main's shot only for a masked match", () => {
  test.each([
    ["a plain match", { shot: none, bytes: png(), pick: plain, status: "unchanged" }],
    ["a changed shot", { shot: none, bytes: png(4), pick: plain, status: "changed" }],
    [
      "a shot that declares the area itself",
      { shot: own, bytes: png(20), pick: masking, status: "unchanged" },
    ],
  ])("%s: one fetch", async (_, { shot, bytes, pick, status }) => {
    expect(await measured(shot, bytes, pick)).toEqual({
      fetched: ["b"],
      results: [["b", status, undefined]],
    });
  });

  test("a masked match whose main shot is another: two, the second against main", async () => {
    expect(await measured(none, png(20), masking)).toEqual({
      fetched: ["b", "m"],
      results: [
        ["b", "unchanged", undefined],
        ["m", "changed", "main"],
      ],
    });
  });

  test("a masked match on the baseline's own bytes: two, as the server compares image keys", async () => {
    const sha256 = createHash("sha256").update(png()).digest("hex");
    const pick: BaselinePick = { ...masking, baseline: { ...picked("b", rightHalf), sha256 } };
    expect(await measured(none, png(), pick)).toEqual({
      fetched: ["b", "m"],
      results: [
        ["b", "unchanged", undefined],
        ["m", "unchanged", "main"],
      ],
    });
  });

  test("a masked match when main holds no shot: one", async () => {
    const pick: BaselinePick = { ...masking, main_behind_area: null };
    delete pick.main;
    expect(await measured(none, png(20), pick)).toEqual({
      fetched: ["b"],
      results: [["b", "unchanged", undefined]],
    });
  });
});

/** A ci project whose pick is `masking`, both baselines white. */
function server() {
  return fakeServer((c: Call) => {
    if (c.method === "POST" && c.url.endsWith("/api/v1/builds"))
      return Response.json({ id: "b1", diffLocation: "ci" }, { status: 201 });
    if (c.url.endsWith("/baselines")) {
      const keys: unknown =
        typeof c.body === "object" && c.body !== null && Reflect.get(c.body, "keys");
      if (!Array.isArray(keys)) throw new Error("no keys sent");
      const baselines = keys.map((key: unknown) => ({ key, ...masking }));
      return Response.json({ api_version: 1, diff_location: "ci", baselines });
    }
    if (c.method === "GET" && c.url.includes("/images/")) return new Response(png());
    return undefined;
  });
}

test("an upload sends main's change but counts, re-captures and notes none", async () => {
  const { dir: cwd } = await repo(1, 1);
  const dir = await snapshotDir([entry("home")]);
  await Bun.write(join(dir, "home/desktop.png"), png(20));
  const asked: string[] = [];
  const recapture = async (): Promise<Shoot> => {
    asked.push("recapture");
    return { png: png(20), ignore: [], media: [] };
  };
  const note = async () => {
    asked.push("note");
    return "a red square";
  };
  const fake = server();
  const progress = newUploadProgress();
  const result = await uploadSnapshots(
    { dir, server: "https://ps.example", token: "psci_t", git: gitOpts(cwd) },
    { fetch: fake.fetch, recapture, describe: note, progress },
  );
  const put = fake.calls.find((c) => c.method === "PUT");
  // `against` stays in the CLI: the server knows main's result by the shot it names.
  expect(metaOf(put?.body).ci?.results).toEqual([
    expect.objectContaining({ baselineId: "b", status: "unchanged" }),
    expect.objectContaining({ baselineId: "m", status: "changed" }),
  ]);
  expect(asked).toEqual([]);
  expect(progress.changed).toBe(0);
  expect(result.changed).toEqual([]);
});
