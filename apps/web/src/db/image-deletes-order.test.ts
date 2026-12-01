import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { context, rows } from "#/diff/test-builds";
import { sha256Bytes } from "#/lib/crypto";
import { ImageUnknownError } from "./builds";
import { putHeldSnapshots } from "./held-snapshots";
import { planOrphans } from "./orphans";
import { builds } from "./schema";
import {
  NOW,
  beforeRowWrite,
  images,
  input,
  opened,
  pausedSweep,
  pngOf,
  renameImage,
  send,
  storeFor,
  stored,
} from "./test-sweep-race";

/**
 * Each side writes before it reads: the sweep marks before it reads the rows again, and an upload
 * writes its row before it reads the marks. These put the sweep's mark and re-read between an
 * upload's check of the stored image and its row write, so an upload that read the marks before its
 * row would find none and lose its image.
 */

describe("an upload reads the marks after its row", () => {
  test("a shot sent with bytes the org holds waits for a sweep that marked just before its row", async () => {
    const ctx = await context();
    const png = pngOf(2);
    const { build: old, row } = await stored(ctx, png);
    await ctx.db.delete(builds).where(eq(builds.id, old.id));
    const plan = await planOrphans(ctx.db, storeFor(ctx), { now: NOW });
    const build = await opened(ctx, 5);
    const sweep = pausedSweep(ctx, plan);
    const db = beforeRowWrite(ctx.db, sweep.start);
    // The upload's first wait lets the sweep delete and clear.
    await send(ctx, build, png, { db, hooks: { sleep: sweep.finish } });
    await sweep.finish();
    expect(images(ctx)).toContain(row.imageKey);
  });

  test("a shot sent by hash is refused when a sweep marked just before its row", async () => {
    const ctx = await context();
    const png = pngOf(2);
    const { row } = await stored(ctx, png);
    await renameImage(ctx, row.id, "builds/elsewhere.png");
    const plan = await planOrphans(ctx.db, storeFor(ctx), { now: NOW });
    expect(plan.orphans.map((o) => o.key)).toEqual([row.imageKey]);
    // The upload's lookup finds the image; the sweep's re-read does not; the upload's second
    // lookup does again, so only the mark can refuse it.
    await renameImage(ctx, row.id, row.imageKey);
    const sweep = pausedSweep(ctx, plan);
    const db = beforeRowWrite(ctx.db, async () => {
      await renameImage(ctx, row.id, "builds/elsewhere.png");
      await sweep.start();
      await renameImage(ctx, row.id, row.imageKey);
    });
    const build = await opened(ctx, 5);
    const refused = await send(ctx, build, png, { byHash: true, db }).catch((e: unknown) => e);
    await sweep.finish();
    expect(refused).toBeInstanceOf(ImageUnknownError);
    expect(await rows(ctx, build)).toEqual([]);
    expect(images(ctx)).not.toContain(row.imageKey);
  });

  test("held shots registered in a batch come back as missing when a sweep marked just before their rows", async () => {
    const ctx = await context();
    const png = pngOf(2);
    const sha256 = await sha256Bytes(png.buffer);
    const { row } = await stored(ctx, png);
    await renameImage(ctx, row.id, "builds/elsewhere.png");
    const plan = await planOrphans(ctx.db, storeFor(ctx), { now: NOW });
    await renameImage(ctx, row.id, row.imageKey);
    const sweep = pausedSweep(ctx, plan);
    const db = beforeRowWrite(ctx.db, async () => {
      await renameImage(ctx, row.id, "builds/elsewhere.png");
      await sweep.start();
      await renameImage(ctx, row.id, row.imageKey);
    });
    const build = await opened(ctx, 5);
    const reply = await putHeldSnapshots({ db }, build, [{ input, sha256 }]);
    await sweep.finish();
    expect(reply).toEqual({ stored: 0, missing: [sha256] });
    expect(await rows(ctx, build)).toEqual([]);
  });
});
