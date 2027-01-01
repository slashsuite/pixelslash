import type { A11y } from "@slashsuite/pixelslash-engine/a11y-entry";
import type { Composition } from "@slashsuite/pixelslash-engine/composition-entry";
import { readPngSize } from "@slashsuite/pixelslash-engine/diff";
import { SQL, and, count, eq, not, sql } from "drizzle-orm";
import type { CiUpload } from "#/diff/ci-result";
import { sha256Bytes } from "#/lib/crypto";
import { type PartTimer, timeIf, timedBlobs } from "#/server/server-timing";
import type { BlobStore } from "#/storage/blobs";
import { type Db, NotFoundError } from "./db";
import { type SentFlake, labelFlake } from "./flakes";
import { type Held, type HeldImage, heldImages } from "./held-images";
import { type Reused, type UploadDeps, reuseRefused } from "./image-deletes";
import { tableCells } from "./insert-select";
import { heldShot } from "./markers";
import { refuseShotsOverPlan } from "./plan-limits";
import { type CiShot, putMasks, putMetrics } from "./shot-parts";
import { arrival } from "./schema-columns";
import { snapshotStem } from "./stem";
import { decidedNow } from "./verdict";
import {
  type BuildTimings,
  type DiffOptions,
  type FlakyPolicy,
  type IgnoreRect,
  builds,
  snapshots,
} from "./schema";
import { buildShots, unchangedShots } from "./schema-unchanged-shots";
import { shotById } from "./unchanged-shots";
import { entryKeyed, hasRow } from "./held-entries";

export type Build = typeof builds.$inferSelect;

export type NewBuild = {
  commitSha: string;
  branch: string;
  mergeBaseSha: string | null;
  ancestorShas: string[];
  prNumber: number | null;
  /** The CI run that opened it (`GITHUB_RUN_ID`); absent or null when the client sent none. */
  ciRunId?: number | null;
  /** The uploader's brief (PS-232), trimmed; null when none was sent. */
  brief?: string | null;
  /** A bundle build's render plan, as JSON (`docs/storybook-bundle-render.md`); absent or null for a client capture. */
  renderPlan?: string | null;
};

/** What a shot is: a name and a fixed variant, plus what rendered it. */
export type SnapshotInput = {
  name: string;
  platform: string;
  browser: string;
  viewport: string;
  theme: string;
  tags: string[];
  diff: DiffOptions;
  ignore: IgnoreRect[];
  fingerprint: {
    image: string;
    browser: string;
    fonts: string;
    /** Native only (PS-293): absent on a web shot, so its stored fingerprint is unchanged. */
    platform?: string;
    device?: string;
    scale?: string;
  };
  /** The flaky policy the shot's config gives it (ob 1724); absent or null is `review`. */
  flaky?: FlakyPolicy | null;
  /** The judge's sentence on what changed (ob 1745); shown, never used to decide anything. */
  changeNote?: string | null;
  /** A composition-only project's findings (ob 1850); shown, never used to decide anything. */
  composition?: Composition | null;
  /** The page's accessibility scan (PS-238); null or absent is not scanned. Shown only. */
  a11y?: A11y | null;
};

/** The build exists but can no longer change. */
export class BuildFinalisedError extends Error {
  constructor() {
    super("build is finalised");
    this.name = "BuildFinalisedError";
  }
}

/**
 * A shot was sent by hash and the project holds no image with that hash (PS-424): a 409 with the
 * code `image_unknown`. The CLI then sends that shot with its file.
 */
export class ImageUnknownError extends Error {
  static readonly CODE = "image_unknown";
  readonly code = ImageUnknownError.CODE;
  constructor() {
    super("no image with that sha256 is held by this project: send the PNG");
    this.name = "ImageUnknownError";
  }
}

/** Finalise named a shot count the build does not hold. */
export class SnapshotCountError extends Error {
  constructor(expected: number, actual: number) {
    super(`build holds ${actual} snapshots, finalise expected ${expected}`);
    this.name = "SnapshotCountError";
  }
}

export async function createBuild(
  db: Db,
  projectId: string,
  input: NewBuild,
  status: "uploading" | "passed" = "uploading",
): Promise<string> {
  const id = crypto.randomUUID();
  const createdAt = arrival();
  // A skipped build is decided as it is made.
  const decidedAt = status === "passed" ? decidedNow(projectId) : null;
  await db.insert(builds).values({ id, projectId, ...input, status, createdAt, decidedAt });
  return id;
}

/** Scoped to the project: another project's build is the same 404 as a missing one. */
export async function getBuild(db: Db, projectId: string, buildId: string): Promise<Build> {
  const [row] = await db
    .select()
    .from(builds)
    .where(and(eq(builds.id, buildId), eq(builds.projectId, projectId)));
  if (!row) throw new NotFoundError("build");
  return row;
}

/** One upload: the shot's meta, its PNG (or the hash of one the project holds) and, from a CI project's CLI, what it measured (ob 1727). */
export type SentSnapshot = {
  input: SnapshotInput;
  png: ArrayBuffer | HeldImage;
  /** The layout metrics file's bytes (PS-294), already checked; absent or null is none. */
  metrics?: ArrayBuffer | null;
  ci?: CiShot | null;
  /** The CLI found the shot flaky (ob 1737): its record and re-captures. */
  flake?: SentFlake | null;
};

/** What a shot carries only to be shown: the judge's note, the composition findings and the a11y scan. */
const shown = (input: SnapshotInput) => ({
  changeNote: input.changeNote ?? null,
  composition: input.composition ?? null,
  a11y: input.a11y ?? null,
});

/**
 * Where an image is stored: once per org, under its own hash, so every build and project of the org
 * that sends the same bytes points at the one blob. Shots stored before this read their old key
 * (`builds/<id>/<stem>.png`) from their row, which still works.
 */
export const imageKeyOf = (sha256: string) => `images/${sha256}.png`;

/** The shot's image: stored under its hash when it came with its bytes and the org lacks it, else the one a hash names. */
async function imageOf(
  { db, blobs, timer }: { db: Db; blobs: BlobStore; timer?: PartTimer | undefined },
  build: Build,
  png: ArrayBuffer | HeldImage,
): Promise<{ image: Held; reused: Reused }> {
  if (!(png instanceof ArrayBuffer)) {
    const held = (
      await timeIf(timer, "db", () => heldImages(db, build.projectId, [png.sha256]))
    ).get(png.sha256);
    if (!held) throw new ImageUnknownError();
    return { image: held, reused: { sha256: png.sha256 } };
  }
  const imageSha256 = await timeIf(timer, "digest", () => sha256Bytes(png));
  const imageKey = imageKeyOf(imageSha256);
  const stored = await blobs.has(imageKey);
  if (!stored) await blobs.put(imageKey, png, "image/png");
  const image = { imageKey, imageSha256, imageSize: readPngSize(new Uint8Array(png)) };
  return { image, reused: stored ? { bytes: png } : null };
}

/**
 * What `putSnapshot` writes besides the shot's identity. The image comes first: a hash the project
 * does not hold is refused before anything is written (PS-424).
 */
async function rowFields(
  { db, blobs, timer }: { db: Db; blobs: BlobStore; timer?: PartTimer | undefined },
  build: Build,
  stem: string,
  { input, png, metrics = null, ci = null, flake = null }: SentSnapshot,
) {
  const { image, reused } = await imageOf({ db, blobs, timer }, build, png);
  const ciResults = await putCiResults(blobs, stem, ci, image);
  const fields = fieldsOf(input, image, {
    metricsKey: await putMetrics(blobs, stem, metrics),
    ciResults,
    flake,
  });
  return { fields, reuse: { imageKey: image.imageKey, reused } };
}

/** A shot's row values besides its identity: what `rowFields` writes, from parts already stored. */
export function fieldsOf(
  input: SnapshotInput,
  image: Held,
  parts: { metricsKey: string | null; ciResults: CiUpload | null; flake: SentFlake | null },
) {
  return {
    tags: input.tags,
    diffOptions: input.diff,
    ignore: input.ignore,
    envFingerprint: JSON.stringify(input.fingerprint),
    ...image,
    metricsKey: parts.metricsKey,
    ciResults: parts.ciResults,
    flakyPolicy: input.flaky ?? parts.flake?.record.policy ?? null,
    ...shown(input),
  };
}

/**
 * A CI project's results with their masks stored, sized by the CLI's image or, for a shot sent by
 * hash, by the held image. A held image with no recorded size cannot be checked against its masks:
 * the shot is refused so the client sends the PNG.
 */
async function putCiResults(
  blobs: BlobStore,
  stem: string,
  ci: CiShot | null,
  image: Held,
): Promise<CiUpload | null> {
  if (!ci) return null;
  const size = ci.image ?? image.imageSize;
  if (!size) throw new ImageUnknownError();
  return putMasks(blobs, stem, { ...ci, image: size });
}

/** `where` clause shared by every insert-select: the build is still uploading. */
export const stillUploading = (buildId: string): SQL =>
  sql`where exists (select 1 from ${builds} where ${builds.id} = ${buildId} and ${builds.status} = 'uploading')`;

/**
 * `select <the row's values> where the build is still uploading`, for `insert ... select`: no row
 * comes out once the build has left `uploading`, so the insert (and its upsert) writes nothing.
 */
function whileUploading(buildId: string, row: typeof snapshots.$inferInsert): SQL {
  return sql`select ${sql.join(tableCells(snapshots, row), sql`, `)} ${stillUploading(buildId)}`;
}

/**
 * Store a shot's PNG and its row. Sending the same name + variant again replaces the row, which
 * then names the second PNG's blob. The PNG is stored once per org under its hash, so bytes the org
 * already holds are not written again. The blob goes first, so a failed put leaves no row to count.
 *
 * A shot sent by hash (PS-424) has no PNG: its row takes `imageKey`, `imageSha256` and `imageSize`
 * from a finished build of the same project that holds that hash, and everything else (masks,
 * metrics, flaky-shot captures) is stored under the shot's own stem as for any shot. With no such
 * build it throws `ImageUnknownError` before anything is written. A hash is never trusted for
 * bytes the server received: a shot sent with its PNG is hashed here.
 *
 * A row that names an image this call did not put is checked against the orphan sweep after it is
 * written (`reuseRefused`). `hooks` are for tests only.
 */
export async function putSnapshot(
  { db, blobs, timer, hooks }: UploadDeps,
  build: Build,
  sent: SentSnapshot,
): Promise<{ id: string }> {
  if (build.status !== "uploading") throw new BuildFinalisedError();
  const { name, platform, browser, viewport, theme } = sent.input;
  const stem = await timeIf(timer, "digest", () =>
    snapshotStem({ buildId: build.id, name, platform, browser, viewport, theme }),
  );
  const timed = timedBlobs(blobs, timer);
  const { fields, reuse } = await rowFields({ db, blobs: timed, timer }, build, stem, sent);
  const { flake = null } = sent;
  const key = { name, platform, browser, viewport, theme };
  await hooks?.beforeRow?.();
  // The row is written only while the build is still `uploading`, in the same statement: a
  // finalise between the check above and here (PS-398) leaves no row and no change to one.
  const [row] = await timeIf(timer, "db", () =>
    db
      .insert(snapshots)
      .select(
        whileUploading(build.id, {
          id: crypto.randomUUID(),
          buildId: build.id,
          name,
          platform,
          browser,
          viewport,
          theme,
          ...fields,
        }),
      )
      .onConflictDoUpdate({
        target: [
          snapshots.buildId,
          snapshots.name,
          snapshots.platform,
          snapshots.browser,
          snapshots.viewport,
          snapshots.theme,
        ],
        set: fields,
      })
      .returning({ id: snapshots.id, flakeId: snapshots.flakeId }),
  );
  if (!row) throw new BuildFinalisedError();
  // A key held as an `unchanged_shots` entry (sent by hash before) now takes this row instead.
  // Dropped after the row is written: a batch's entry written meanwhile is dropped here, and one
  // written after it finds the row and is not written (`putHeldSnapshots`). Whatever the build's
  // status: a finalise since the row was written leaves the entry beside it otherwise.
  await hooks?.beforeDrop?.();
  await timeIf(timer, "db", () => db.delete(unchangedShots).where(entryKeyed(build.id, key)));
  if (await reuseRefused({ db, blobs: timed, hooks }, build.projectId, { rowId: row.id, ...reuse }))
    throw new ImageUnknownError();
  await timeIf(timer, "flake", () =>
    labelFlake(
      { db, blobs },
      {
        id: row.id,
        buildId: build.id,
        projectId: build.projectId,
        key,
        imageKey: fields.imageKey,
        stem,
        flakeId: row.flakeId,
      },
      flake,
    ),
  );
  return { id: row.id };
}

/**
 * Close the build to further uploads and hand it to processing. `expected` is how many
 * shots the client sent: a short count means an upload was lost, so the build stays open.
 * Finalising twice is fine (a retry after a lost reply); a changed count after that is not.
 * `close.timings` are the CLI's step timings, stored with it.
 * `close.shotsPerBuild` is the org plan's limit, if it sets one: a build over it is refused and stays
 * open, so the shots it holds are never diffed. A retry of a build already past uploading is not.
 */
export async function finaliseBuild(
  db: Db,
  build: Build,
  expected: number,
  close: { timings?: BuildTimings | null; shotsPerBuild?: number | undefined } = {},
): Promise<Build> {
  // An unchanged shot held without a row of its own is a delivered shot too (`unchanged_shots`).
  // One whose key has just taken a row, and that is about to be dropped, is the same shot: counted once.
  const narrow = db.$count(
    unchangedShots,
    and(eq(unchangedShots.buildId, build.id), not(hasRow(db))),
  );
  // Both in one statement: a diff already running can turn an entry into a row between two.
  const [held] = await db
    .select({ rows: count(), narrow })
    .from(snapshots)
    // Removed markers are written by the diff, not uploaded, so they never count as deliveries.
    .where(and(eq(snapshots.buildId, build.id), heldShot()));
  const actual = (held?.rows ?? 0) + (held?.narrow ?? 0);
  if (actual !== expected) throw new SnapshotCountError(expected, actual);
  // A retry after a lost reply: the build already moved on and is being, or has been, diffed.
  if (build.status !== "uploading") return build;
  refuseShotsOverPlan(actual, close.shotsPerBuild);
  await db
    .update(builds)
    .set({ status: "processing", timings: close.timings ?? null })
    .where(and(eq(builds.id, build.id), eq(builds.status, "uploading")));
  return getBuild(db, build.projectId, build.id);
}

/**
 * The diff options a shot is to be compared with, as the customer's config resolved them at
 * upload. Keys left out take the engine default. The server diff reads them here.
 */
export async function snapshotDiffOptions(db: Db, snapshotId: string): Promise<DiffOptions> {
  const [row] = await db
    .select({ diffOptions: buildShots.diffOptions })
    .from(buildShots)
    .where(shotById(snapshotId));
  if (!row) throw new NotFoundError("snapshot");
  return row.diffOptions;
}
