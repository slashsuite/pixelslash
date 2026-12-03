import { describe, expect, test } from "vitest";
import { type BlobStore, orgBlobs, rawStore, sizeAlertMarks } from "./blobs";

function memoryStore() {
  const data = new Map<string, ArrayBuffer | ReadableStream>();
  const store: BlobStore = {
    put: async (key, body) => void data.set(key, body),
    get: async () => null,
    has: async (key) => data.has(key),
    delete: async (key) => void data.delete(key),
  };
  return { raw: rawStore(store), keys: () => [...data.keys()] };
}

const png = () => new ArrayBuffer(1);

describe("org blob scoping", () => {
  test("keys land under the org's prefix and cannot climb out of it", async () => {
    const { raw, keys } = memoryStore();
    const blobs = orgBlobs(raw, "org-1");
    await blobs.put("builds/b1/home.png", png(), "image/png");

    expect(keys()).toEqual(["orgs/org-1/builds/b1/home.png"]);
    expect(() => blobs.put("../org-2/secret.png", png(), "image/png")).toThrow(/unsafe/);
    expect(() => blobs.put("/abs.png", png(), "image/png")).toThrow(/unsafe/);
    expect(() => orgBlobs(raw, "../x").put("a.png", png(), "image/png")).toThrow(/unsafe/);
  });

  test.each(["", ".", ".."])(
    "the org id %j is refused, so no write lands outside one org",
    (id) => {
      const { raw, keys } = memoryStore();
      expect(() => orgBlobs(raw, id).put("a.png", png(), "image/png")).toThrow(/unsafe org id/);
      expect(keys()).toEqual([]);
    },
  );

  test("a key segment of . or .. is refused", () => {
    const blobs = orgBlobs(memoryStore().raw, "org-1");
    expect(() => blobs.put("./a.png", png(), "image/png")).toThrow(/unsafe blob key/);
    expect(() => blobs.put("builds/../a.png", png(), "image/png")).toThrow(/unsafe blob key/);
  });

  test("the size alert's marker is the one write outside every org, under ops/", async () => {
    const { raw, keys } = memoryStore();
    const marks = sizeAlertMarks(raw);
    expect(await marks.sent("2026-12-03")).toBe(false);
    await marks.mark("2026-12-03");
    expect(await marks.sent("2026-12-03")).toBe(true);
    expect(keys()).toEqual(["ops/size-alert/2026-12-03"]);
  });

  test("a raw store does not carry its writes", () => {
    const { raw } = memoryStore();
    expect(Object.keys(raw).toSorted()).toEqual(["get", "has"]);
  });
});
