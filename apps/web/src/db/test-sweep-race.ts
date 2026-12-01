import { eq } from "drizzle-orm";
import { FINGERPRINT, type Ctx, onlyShot, sha, upload } from "#/diff/test-builds";
import { RED, shot } from "#/diff/test-shots";
import { sha256Bytes } from "#/lib/crypto";
import { orgSweepBlobs } from "#/storage/blobs";
import { type Build, createBuild, getBuild, putSnapshot } from "./builds";
import type { Db } from "./db";
import type { UploadHooks } from "./image-deletes";
import { type OrphanPlan, applyOrphans } from "./orphans";
import { snapshots } from "./schema";

/** An upload against the orphan sweep: the shots, builds and seams the race tests share. Tests only. */

export const NOW = new Date("2026-10-28T12:00:00Z");

export const storeFor = (ctx: Ctx) => (orgId: string) => orgSweepBlobs(ctx.blobs.store, orgId);
export const images = (ctx: Ctx) =>
  [...ctx.blobs.data.keys()]
    .filter((k) => k.startsWith(`orgs/${ctx.orgId}/images/`))
    .map((k) => k.slice(`orgs/${ctx.orgId}/`.length));

export const pngOf = (n: number) => shot({ blocks: [{ x: n, y: n, w: 12, h: 12, rgb: RED }] });

export const input = {
  name: "pricing",
  platform: "linux",
  browser: "chromium",
  viewport: "1280x720",
  theme: "light",
  tags: [],
  diff: {},
  ignore: [],
  fingerprint: FINGERPRINT,
  flaky: null,
};

/** A finished build of one shot, on a branch of its own: the image it stores is `images/<hash>.png`. */
export async function stored(ctx: Ctx, png: Uint8Array<ArrayBuffer>) {
  const build = await upload(ctx, { branch: "feature-2", commit: sha(2), shots: [{ png }] });
  return { build, row: await onlyShot(ctx, build) };
}

/** An open build, as a client has before it sends its shots. */
export async function opened(ctx: Ctx, n: number): Promise<Build> {
  const id = await createBuild(ctx.db, ctx.projectId, {
    commitSha: sha(n),
    branch: `upload-${n}`,
    mergeBaseSha: null,
    ancestorShas: [],
    prNumber: null,
    brief: null,
  });
  return getBuild(ctx.db, ctx.projectId, id);
}

/** Send `png` to `build` with its bytes, or by its hash alone; through `db` when given. */
export const send = async (
  ctx: Ctx,
  build: Build,
  png: Uint8Array<ArrayBuffer>,
  { byHash = false, hooks, db = ctx.db }: { byHash?: boolean; hooks?: UploadHooks; db?: Db } = {},
) =>
  putSnapshot({ db, blobs: ctx.scoped, hooks }, build, {
    input,
    png: byHash ? { sha256: await sha256Bytes(png.buffer) } : png.buffer,
    flake: null,
  });

/** Point a row at another key, so the sweep's reads do not see it name `key`; and back. */
export const renameImage = (ctx: Ctx, id: string, key: string) =>
  ctx.db.update(snapshots).set({ imageKey: key }).where(eq(snapshots.id, id));

/**
 * A sweep of `plan` that `start` runs up to its re-read (marked, rows read again) and holds there;
 * `finish` lets it delete and clear, and waits for it.
 */
export function pausedSweep(ctx: Ctx, plan: OrphanPlan) {
  const reread = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let done: Promise<unknown> = Promise.resolve();
  return {
    start: async () => {
      done = applyOrphans(ctx.db, storeFor(ctx), plan, {
        afterReread: async () => {
          reread.resolve();
          await release.promise;
        },
      });
      await Promise.race([reread.promise, done]);
    },
    finish: async () => {
      release.resolve();
      await done;
    },
  };
}

/** Wrap a builder so that awaiting it runs `before` first. */
function runsFirst<T extends object>(builder: T, before: () => Promise<void>): T {
  return new Proxy(builder, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      if (prop === "then")
        return (ok?: (v: unknown) => unknown, fail?: (e: unknown) => unknown) =>
          before().then((): unknown => Reflect.apply(value, target, [ok, fail]));
      return (...args: unknown[]) => {
        const out: unknown = Reflect.apply(value, target, args);
        return out && typeof out === "object" ? runsFirst(out, before) : out;
      };
    },
  });
}

/** `db`, with `before` run once just before the upload's first write to `snapshots` goes out. */
export function beforeRowWrite(db: Db, before: () => Promise<void>): Db {
  let ran = false;
  const once = async () => {
    if (ran) return;
    ran = true;
    await before();
  };
  return new Proxy(db, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const out: unknown = Reflect.apply(value, target, args);
        if (prop !== "insert" || args[0] !== snapshots || !out || typeof out !== "object")
          return out;
        return runsFirst(out, once);
      };
    },
  });
}
