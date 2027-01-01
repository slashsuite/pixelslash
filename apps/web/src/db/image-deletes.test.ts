import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { context, onlyShot, rows } from "#/diff/test-builds";
import { sha256Bytes } from "#/lib/crypto";
import { ImageUnknownError, putSnapshot } from "./builds";
import { putHeldSnapshots } from "./held-snapshots";
import { SWEEP_WAIT_MS, type UploadHooks } from "./image-deletes";
import { applyOrphans, planOrphans } from "./orphans";
import { builds } from "./schema";
import { imageDeletes } from "./schema-image-deletes";
import {
  NOW,
  images,
  input,
  opened,
  pngOf,
  renameImage,
  send,
  storeFor,
  stored,
} from "./test-sweep-race";

/**
 * An upload that names a stored image without putting it, against the orphan sweep deleting that
 * image. The hooks put the upload exactly where the race is: after the sweep has read the rows again
 * and before it deletes.
 */

/** A sleep whose first call opens `waiting` and holds until `release` settles; later calls return at once. */
function pauseOnce(waiting: () => void, release: Promise<void>): UploadHooks["sleep"] {
  let paused = false;
  return async () => {
    if (paused) return;
    paused = true;
    waiting();
    await release;
  };
}

const noSleep: UploadHooks["sleep"] = () => {
  throw new Error("the upload waited for a sweep");
};

describe("an upload against the orphan sweep", () => {
  test("a shot sent with bytes the org holds, between the re-read and the delete, puts them again", async () => {
    const ctx = await context();
    const png = pngOf(2);
    const { build: old, row } = await stored(ctx, png);
    await ctx.db.delete(builds).where(eq(builds.id, old.id));
    const plan = await planOrphans(ctx.db, storeFor(ctx), { now: NOW });
    expect(plan.orphans.map((o) => o.key)).toEqual([row.imageKey]);

    const build = await opened(ctx, 5);
    // The upload's first wait holds until the sweep is done.
    const waiting = Promise.withResolvers<void>();
    const sweepDone = Promise.withResolvers<void>();
    const hooks: UploadHooks = { sleep: pauseOnce(waiting.resolve, sweepDone.promise) };
    let sent: Promise<unknown> = Promise.resolve();
    const result = await applyOrphans(ctx.db, storeFor(ctx), plan, {
      afterReread: async () => {
        sent = send(ctx, build, png, { hooks });
        await Promise.race([waiting.promise, sent]);
      },
    });
    expect(result.blobsDeleted).toBe(1);
    expect(images(ctx)).not.toContain(row.imageKey);
    sweepDone.resolve();
    await sent;
    expect((await onlyShot(ctx, build)).imageKey).toBe(row.imageKey);
    expect(images(ctx)).toContain(row.imageKey);
    expect(await ctx.db.select().from(imageDeletes)).toEqual([]);
  });

  test("a shot sent by hash, between the re-read and the delete, is refused and leaves no row", async () => {
    const ctx = await context();
    const png = pngOf(2);
    const { row } = await stored(ctx, png);
    // The finished build the upload's lookup finds is gone by the sweep's reads: it names another
    // key for them, and the image only for the upload's lookup.
    await renameImage(ctx, row.id, "builds/elsewhere.png");
    const plan = await planOrphans(ctx.db, storeFor(ctx), { now: NOW });
    expect(plan.orphans.map((o) => o.key)).toEqual([row.imageKey]);

    const build = await opened(ctx, 5);
    let refused: unknown = null;
    await applyOrphans(ctx.db, storeFor(ctx), plan, {
      afterReread: async () => {
        await renameImage(ctx, row.id, row.imageKey);
        refused = await send(ctx, build, png, { byHash: true }).catch((e: unknown) => e);
        await renameImage(ctx, row.id, "builds/elsewhere.png");
      },
    });
    expect(refused).toBeInstanceOf(ImageUnknownError);
    expect(await rows(ctx, build)).toEqual([]);
    expect(images(ctx)).not.toContain(row.imageKey);
  });

  test("held shots registered in a batch, between the re-read and the delete, come back as missing", async () => {
    const ctx = await context();
    const png = pngOf(2);
    const { row } = await stored(ctx, png);
    await renameImage(ctx, row.id, "builds/elsewhere.png");
    const plan = await planOrphans(ctx.db, storeFor(ctx), { now: NOW });
    const sha256 = await sha256Bytes(png.buffer);

    const build = await opened(ctx, 5);
    let reply: unknown = null;
    await applyOrphans(ctx.db, storeFor(ctx), plan, {
      afterReread: async () => {
        await renameImage(ctx, row.id, row.imageKey);
        reply = await putHeldSnapshots({ db: ctx.db }, build, [
          { input, sha256 },
          { input: { ...input, name: "home" }, sha256 },
        ]);
        await renameImage(ctx, row.id, "builds/elsewhere.png");
      },
    });
    expect(reply).toEqual({ stored: 0, missing: [sha256], unchanged: [] });
    expect(await rows(ctx, build)).toEqual([]);
  });

  test("a shot sent with bytes the org holds, with a whole sweep between its check and its row, puts them again", async () => {
    const ctx = await context();
    const png = pngOf(2);
    const { build: old, row } = await stored(ctx, png);
    await ctx.db.delete(builds).where(eq(builds.id, old.id));
    const plan = await planOrphans(ctx.db, storeFor(ctx), { now: NOW });
    const build = await opened(ctx, 5);
    // The sweep marks, reads, deletes and clears after the upload found the blob and before its row.
    const blobs = {
      ...ctx.scoped,
      has: async (key: string) => {
        const found = await ctx.scoped.has(key);
        await applyOrphans(ctx.db, storeFor(ctx), plan);
        return found;
      },
    };
    await putSnapshot({ db: ctx.db, blobs, hooks: { sleep: noSleep } }, build, {
      input,
      png: png.buffer,
      flake: null,
    });
    expect(images(ctx)).toContain(row.imageKey);
  });

  test("a shot sent by hash, with a whole sweep between its lookup and its row, is refused", async () => {
    const ctx = await context();
    const png = pngOf(2);
    const { build: old, row } = await stored(ctx, png);
    // After the row: the build the lookup found is gone, and a sweep has deleted its image and
    // cleared its mark.
    const afterRow = async () => {
      await ctx.db.delete(builds).where(eq(builds.id, old.id));
      ctx.blobs.data.delete(`orgs/${ctx.orgId}/${row.imageKey}`);
    };
    const build = await opened(ctx, 5);
    await expect(send(ctx, build, png, { byHash: true, hooks: { afterRow } })).rejects.toThrow(
      ImageUnknownError,
    );
    expect(await rows(ctx, build)).toEqual([]);
  });

  test("held shots registered in a batch, with a whole sweep between the lookup and the rows, come back as missing", async () => {
    const ctx = await context();
    const png = pngOf(2);
    const { build: old, row } = await stored(ctx, png);
    const sha256 = await sha256Bytes(png.buffer);
    const afterRow = async () => {
      await ctx.db.delete(builds).where(eq(builds.id, old.id));
      ctx.blobs.data.delete(`orgs/${ctx.orgId}/${row.imageKey}`);
    };
    const build = await opened(ctx, 5);
    expect(
      await putHeldSnapshots({ db: ctx.db, hooks: { afterRow } }, build, [{ input, sha256 }]),
    ).toEqual({
      stored: 0,
      missing: [sha256],
      unchanged: [],
    });
    expect(await rows(ctx, build)).toEqual([]);
  });

  test("a mark older than an hour is ignored", async () => {
    const ctx = await context();
    const png = pngOf(2);
    const { row } = await stored(ctx, png);
    const now = Date.now();
    await ctx.db
      .insert(imageDeletes)
      .values({ orgId: ctx.orgId, key: row.imageKey, at: new Date(now - 61 * 60_000) });
    const hooks = { sleep: noSleep, now: () => now };
    await send(ctx, await opened(ctx, 5), png, { hooks });
    await send(ctx, await opened(ctx, 6), png, { byHash: true, hooks });
    // The same mark, read two minutes earlier, is 59 minutes old.
    const fresh = { ...hooks, now: () => now - 2 * 60_000 };
    await expect(
      send(ctx, await opened(ctx, 7), png, { byHash: true, hooks: fresh }),
    ).rejects.toThrow(ImageUnknownError);
  });

  test("a mark that does not go is waited on for ten seconds, then the bytes are put anyway", async () => {
    const ctx = await context();
    const png = pngOf(2);
    const { row } = await stored(ctx, png);
    await ctx.db
      .insert(imageDeletes)
      .values({ orgId: ctx.orgId, key: row.imageKey, at: new Date() });
    let waited = 0;
    const hooks: UploadHooks = {
      sleep: async (ms) => {
        waited += ms;
        // The sweep deletes the blob while the upload waits.
        ctx.blobs.data.delete(`orgs/${ctx.orgId}/${row.imageKey}`);
      },
    };
    await send(ctx, await opened(ctx, 5), png, { hooks });
    expect(waited).toBe(SWEEP_WAIT_MS);
    expect(images(ctx)).toContain(row.imageKey);
  });

  test("the sweep clears its marks when the delete fails", async () => {
    const ctx = await context();
    const { build: old } = await stored(ctx, pngOf(2));
    await ctx.db.delete(builds).where(eq(builds.id, old.id));
    const plan = await planOrphans(ctx.db, storeFor(ctx), { now: NOW });
    const failing = (orgId: string) => ({
      ...storeFor(ctx)(orgId),
      deleteMany: () => Promise.reject(new Error("store down")),
    });
    await expect(applyOrphans(ctx.db, failing, plan)).rejects.toThrow("store down");
    expect(await ctx.db.select().from(imageDeletes)).toEqual([]);
  });
});
