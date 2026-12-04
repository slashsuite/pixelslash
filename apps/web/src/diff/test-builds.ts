import type { diffPngs } from "@slashsuite/pixelslash-engine/diff";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { eq, sql } from "drizzle-orm";
import { setup } from "#/api/test-support";
import {
  type Build,
  type SnapshotInput,
  createBuild,
  finaliseBuild,
  getBuild,
  putSnapshot,
} from "#/db/builds";
import type { Db } from "#/db/db";
import type { SentFlake } from "#/db/flakes";
import { putHeldSnapshots } from "#/db/held-snapshots";
import { type FlakyPolicy, snapshots } from "#/db/schema";
import { snapshotStem } from "#/db/stem";
import { TEST_MODEL_KEY_SECRET } from "#/test/store";
import { sha256Bytes } from "#/lib/crypto";
import { type BlobStore, orgBlobs } from "#/storage/blobs";
import type { ConsumerDeps } from "#/ai/explain-queue";
import { type MemoryQueue, memoryQueue } from "#/ai/explain-queue-kit";
import type { ModelFetch } from "#/ai/model";
import { type ProcessDeps, processBuild } from "./process";

/** Uploading and diffing whole builds, as the CI API does. Tests only. */

export const FINGERPRINT = { image: "version:1", browser: "chromium 148", fonts: "sha256:f" };

/** A 40-character hex SHA, distinct per `n`. */
export const sha = (n: number) => n.toString(16).padStart(40, "0");

export type Shot = {
  name?: string;
  png: Uint8Array<ArrayBuffer>;
  /** What rendered it, when not Linux Chromium: a native shot's platform and its device label. */
  renderer?: { platform: string; browser: string };
  fingerprint?: SnapshotInput["fingerprint"];
  diff?: object;
  ignore?: Array<{ x: number; y: number; width: number; height: number }>;
  tags?: string[];
  flaky?: FlakyPolicy | null;
  flake?: SentFlake | null;
  /** Send the shot by its hash alone, as a CLI does for an image the project holds (PS-424). */
  byHash?: boolean;
  /**
   * Send the shot by hash in the build's one batch of held shots (`putHeldSnapshots`), before the
   * rest, as a CLI does for images the project holds; its image must be held already.
   */
  held?: boolean;
  /** A layout metrics file (`docs/metrics.md`) sent with the shot, stored as the API upload stores it. */
  metrics?: object;
};

export type Ctx = Awaited<ReturnType<typeof setup>> & {
  projectId: string;
  orgId: string;
  userId: string;
  scoped: ReturnType<typeof orgBlobs>;
};

/** What uploading a build needs: a store, a project and its blobs, on any database (ob 1773: a local D1 too). */
export type Uploads = Pick<Ctx, "projectId" | "scoped"> & { db: Db };

export async function context(beforeQuery?: Parameters<typeof setup>[0]): Promise<Ctx> {
  const held = await setup(beforeQuery);
  return {
    ...held,
    projectId: held.acme.project.id,
    orgId: held.acme.org.id,
    userId: held.acme.user.id,
    scoped: orgBlobs(held.deps.store, held.acme.org.id),
  };
}

export type BuildSpec = {
  branch: string;
  commit: string;
  mergeBase?: string;
  ancestors?: string[];
  shots: Shot[];
  /** The uploader's brief (PS-232). */
  brief?: string;
};

const createArgs = (spec: BuildSpec) => ({
  commitSha: spec.commit,
  branch: spec.branch,
  mergeBaseSha: spec.mergeBase ?? null,
  ancestorShas: spec.ancestors ?? [],
  prNumber: null,
  brief: spec.brief ?? null,
});

/** Create a build and send its shots, as a client does before it finalises. */
export async function open(ctx: Uploads, spec: BuildSpec): Promise<Build> {
  const id = await createBuild(ctx.db, ctx.projectId, createArgs(spec));
  const build = await getBuild(ctx.db, ctx.projectId, id);
  await sendHeld(
    ctx,
    build,
    spec.shots.filter((s) => s.held),
  );
  await inOrder(
    spec.shots.filter((s) => !s.held),
    async (s) => {
      await putSnapshot({ db: ctx.db, blobs: ctx.scoped }, build, {
        input: inputOf(s),
        png: s.byHash ? { sha256: await sha256Bytes(s.png.buffer) } : s.png.buffer,
        flake: s.flake ?? null,
        metrics: s.metrics ? new TextEncoder().encode(JSON.stringify(s.metrics)).buffer : null,
      });
      return true;
    },
  );
  return build;
}

/** What a client sends of a shot beside its image. */
export const inputOf = (s: Shot): SnapshotInput => ({
  name: s.name ?? "pricing",
  ...(s.renderer ?? { platform: "linux", browser: "chromium" }),
  viewport: "1280x720",
  theme: "light",
  tags: s.tags ?? [],
  diff: s.diff ?? {},
  ignore: s.ignore ?? [],
  fingerprint: s.fingerprint ?? FINGERPRINT,
  flaky: s.flaky ?? null,
});

/** A build's held shots, by hash in one batch. */
async function sendHeld(ctx: Uploads, build: Build, shots: Shot[]): Promise<void> {
  if (shots.length === 0) return;
  const sent = await Promise.all(
    shots.map(async (s) => ({ input: inputOf(s), sha256: await sha256Bytes(s.png.buffer) })),
  );
  const { missing } = await putHeldSnapshots({ db: ctx.db }, build, sent);
  if (missing.length > 0) throw new Error(`not held: ${missing.join(", ")}`);
}

/** A test that names no model transport reaches none: the call fails instead of going out. */
const noModel: ModelFetch = () => Promise.reject(new Error("no model transport in this test"));

/** The explain queue's consumer for a test: the test's one org store, and no real model. */
export const consumerDeps = ({
  db,
  blobs,
  now,
  modelFetch,
  modelKeySecret = TEST_MODEL_KEY_SECRET,
}: {
  db: Db;
  blobs: BlobStore;
  now?: (() => number) | undefined;
  modelFetch?: ModelFetch | undefined;
  modelKeySecret?: string | undefined;
}): ConsumerDeps => ({
  db,
  blobs: () => blobs,
  now,
  modelFetch: modelFetch ?? noModel,
  modelKeySecret,
});

/** Run a diff (a finalise, a re-run) with an explain queue, then drain it, as the Worker would. */
export async function explaining<T>(
  deps: Parameters<typeof consumerDeps>[0],
  run: (deps: ProcessDeps) => Promise<T>,
): Promise<T> {
  const explain = memoryQueue();
  const { db, blobs, now, modelKeySecret = TEST_MODEL_KEY_SECRET } = deps;
  const result = await run({ db, blobs, now, modelKeySecret, explainQueue: explain.queue });
  await explain.drain(consumerDeps(deps));
  return result;
}

/** What diffing a build may stand in for; see `upload`. */
type RunOptions = {
  now?: () => number;
  db?: Db;
  blobs?: BlobStore;
  diff?: typeof diffPngs | undefined;
  diffLimitMpx?: number | undefined;
  modelFetch?: ModelFetch | undefined;
  /** What opens the project's model key; `null` runs the server without `MODEL_KEY_SECRET`. */
  modelKeySecret?: string | null;
  queue?: MemoryQueue;
};

/** Create, fill and finalise one build, not yet diffed: a test's setup, for `diffFinalised` later. */
export async function finalised(ctx: Uploads, spec: BuildSpec): Promise<Build> {
  return finaliseBuild(ctx.db, await open(ctx, spec), spec.shots.length);
}

/**
 * Diff a build `finalised` returned, as `upload` does; returns it as the database holds it afterwards.
 * For a test that times only the diff, with the upload in its setup.
 */
export async function diffFinalised(
  ctx: Uploads,
  done: Build,
  {
    now,
    db = ctx.db,
    blobs = ctx.scoped,
    diff,
    diffLimitMpx,
    modelFetch,
    modelKeySecret = TEST_MODEL_KEY_SECRET,
    queue,
  }: RunOptions = {},
): Promise<Build> {
  const explain = queue ?? memoryQueue();
  const secret = modelKeySecret ?? undefined;
  await processBuild(
    { db, blobs, now, diff, diffLimitMpx, explainQueue: explain.queue, modelKeySecret: secret },
    done,
  );
  if (!queue)
    await explain.drain(consumerDeps({ db, blobs, now, modelFetch, modelKeySecret: secret }));
  return getBuild(ctx.db, ctx.projectId, done.id);
}

/**
 * Create, fill, finalise and diff one build; returns it as the database holds it afterwards.
 * `now` is the clock the diff measures its budget with; `db` puts a store of the test's own in
 * front of the diff only, so a failure there is not the store the assertions read back from;
 * `blobs` does the same for the images; `diff` stands in for the engine's diff; `diffLimitMpx` is the
 * self-host's pixel limit; `modelFetch` for
 * the project's model. The explain queue (ob 1875) is drained before it returns, unless the test
 * passes its own `queue` to drain when it chooses.
 */
export async function upload(
  ctx: Uploads,
  spec: BuildSpec,
  options: RunOptions = {},
): Promise<Build> {
  return diffFinalised(ctx, await finalised(ctx, spec), options);
}

export async function rows(ctx: Uploads, build: Build) {
  // In the order they were sent, which the tests read by position.
  return ctx.db
    .select()
    .from(snapshots)
    .where(eq(snapshots.buildId, build.id))
    .orderBy(sql`rowid`);
}

/** The one shot a single-shot build holds. */
export async function onlyShot(ctx: Uploads, build: Build) {
  const [row] = await rows(ctx, build);
  if (!row) throw new Error("build has no snapshots");
  return row;
}

/**
 * Put a build's images back in the layout shots had before images were stored by hash: each under
 * its shot's own stem, in the build's folder. For the tests of what old builds still do (the
 * retention sweep reads build folders). The hash-keyed blob goes once no row names it.
 */
export async function legacyLayout(ctx: Uploads, build: Build): Promise<Build> {
  await inOrder(await rows(ctx, build), async (row) => {
    if (!row.imageKey.startsWith("images/")) return true;
    const key = `${await snapshotStem({ ...row, buildId: build.id })}.png`;
    const bytes = await new Response(await ctx.scoped.get(row.imageKey)).arrayBuffer();
    await ctx.scoped.put(key, bytes, "image/png");
    await ctx.db.update(snapshots).set({ imageKey: key }).where(eq(snapshots.id, row.id));
    const [still] = await ctx.db
      .select({ id: snapshots.id })
      .from(snapshots)
      .where(eq(snapshots.imageKey, row.imageKey))
      .limit(1);
    if (!still) await ctx.scoped.delete(row.imageKey);
    return true;
  });
  return build;
}

/** `upload`, its images then put back in the old layout (`legacyLayout`): a build as stored before. */
export const uploadLegacy = async (...args: Parameters<typeof upload>) =>
  legacyLayout(args[0], await upload(...args));
