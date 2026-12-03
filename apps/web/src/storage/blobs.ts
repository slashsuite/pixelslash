/**
 * The blob store's seam: R2 in production, a filesystem or S3 store for a later Docker
 * self-host. A whole bucket is a `RawBlobStore`, which only reads; a write goes through a store scoped
 * to an org (`orgBlobs`) or the operator's one helper (`sizeAlertMarks`).
 */
export interface BlobStore {
  put(key: string, body: ArrayBuffer | ReadableStream, contentType: string): Promise<void>;
  get(key: string): Promise<ReadableStream | null>;
  /** Whether a blob is stored under `key`, without reading it: an image keyed by its hash is put once. */
  has(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
}

/**
 * What the retention sweep needs beyond a request's `BlobStore` (PS-239): list a prefix with its
 * sizes, and delete many keys at once. A separate seam, so only the sweep's store carries it.
 */
export interface SweepBlobStore extends BlobStore {
  /**
   * Every object under the directory `dir` (a key without a trailing slash), with its size and, when
   * the store records it, when it was put (the orphan sweep's grace period reads it).
   */
  list(dir: string): Promise<ListedBlob[]>;
  /**
   * The first page of `dir` (at most 1000 objects on R2), and whether more follow: one call, for a
   * sweep that deletes each page before it asks for the next, so it never needs a cursor.
   */
  listPage(dir: string): Promise<BlobPage>;
  deleteMany(keys: string[]): Promise<void>;
}

type ListedBlob = { key: string; size: number; uploaded?: Date };

/** Marks a raw store, so only `rawStore` makes one: module-private, so no other file can. */
const RAW: unique symbol = Symbol("raw blob store");

/**
 * A whole bucket, as handed out by `server/env.ts`: it reads, and it never writes. Every write goes
 * through a wrapper below (`orgBlobs`, `orgSweepBlobs`, `wholeOrgBlobs`, `sizeAlertMarks`), each
 * under its own prefix, so `tsc` refuses a put or a delete anywhere else, whatever the store is called.
 */
export interface RawBlobStore {
  readonly [RAW]: true;
  get(key: string): Promise<ReadableStream | null>;
  has(key: string): Promise<boolean>;
}

/** A raw store with the sweep's listings; its deletes too go through the wrappers. */
export interface RawSweepStore extends RawBlobStore {
  list(dir: string): Promise<ListedBlob[]>;
  listPage(dir: string): Promise<BlobPage>;
}

/** The writable store behind each raw one. Module-private: the one way from a raw store to a write. */
const writers = new WeakMap<RawBlobStore, BlobStore | SweepBlobStore>();

function writerOf(raw: RawBlobStore): BlobStore {
  const store = writers.get(raw);
  if (!store) throw new Error("not a raw store made by rawStore");
  return store;
}

const isSweep = (store: BlobStore): store is SweepBlobStore => "deleteMany" in store;

function sweepWriterOf(raw: RawSweepStore): SweepBlobStore {
  const store = writerOf(raw);
  if (!isSweep(store)) throw new Error("not a raw sweep store");
  return store;
}

/**
 * `store` as a raw store: its reads, and its writes kept here for the wrappers. A test hands its
 * in-memory store in this way; nothing can turn a raw store back into a writable one.
 */
export function rawStore(store: SweepBlobStore): RawSweepStore;
export function rawStore(store: BlobStore): RawBlobStore;
export function rawStore(store: BlobStore | SweepBlobStore): RawBlobStore | RawSweepStore {
  const reads: RawBlobStore = {
    [RAW]: true,
    get: (key) => store.get(key),
    has: (key) => store.has(key),
  };
  const raw: RawBlobStore | RawSweepStore = isSweep(store)
    ? { ...reads, list: (dir) => store.list(dir), listPage: (dir) => store.listPage(dir) }
    : reads;
  writers.set(raw, store);
  return raw;
}

export type BlobPage = { blobs: ListedBlob[]; more: boolean };

/** R2 deletes at most this many keys in one call. */
const R2_DELETE_BATCH = 1000;

/** The part of an R2 bucket the stores use, so a test can hand in a recording view of one. */
type R2Store = Pick<R2Bucket, "put" | "get" | "head" | "delete">;

/**
 * Both default to R2's own limits: a list page is 1000 keys (no `limit` is passed) and a delete
 * takes at most `R2_DELETE_BATCH` keys. A test passes small numbers to cross a page or a batch
 * without writing a thousand objects.
 */
export interface R2SweepOptions {
  pageSize?: number;
  deleteBatch?: number;
}

export function r2SweepStore(
  bucket: R2Store & Pick<R2Bucket, "list">,
  { pageSize, deleteBatch = R2_DELETE_BATCH }: R2SweepOptions = {},
): RawSweepStore {
  return rawStore({
    ...r2Writer(bucket),
    async list(dir) {
      const found: ListedBlob[] = [];
      /** Read one page of the listing from `cursor`, then the next while the listing is truncated. */
      const listFrom = async (cursor: string | undefined): Promise<void> => {
        const page = await bucket.list({
          prefix: `${dir}/`,
          ...(pageSize && { limit: pageSize }),
          ...(cursor && { cursor }),
        });
        found.push(
          ...page.objects.map((o) => ({ key: o.key, size: o.size, uploaded: o.uploaded })),
        );
        const next = page.truncated ? page.cursor : undefined;
        if (next) await listFrom(next);
      };
      await listFrom(undefined);
      return found;
    },
    async listPage(dir) {
      const page = await bucket.list({ prefix: `${dir}/`, ...(pageSize && { limit: pageSize }) });
      const blobs = page.objects.map((o) => ({ key: o.key, size: o.size, uploaded: o.uploaded }));
      return { blobs, more: page.truncated };
    },
    async deleteMany(keys) {
      /** Delete the keys from offset `at` on, one batch at a time. */
      const deleteFrom = async (at: number): Promise<void> => {
        if (at >= keys.length) return;
        await bucket.delete(keys.slice(at, at + deleteBatch));
        await deleteFrom(at + deleteBatch);
      };
      await deleteFrom(0);
    },
  });
}

/** The bucket as a raw store; its writes go through the wrappers below. */
export const r2BlobStore = (bucket: R2Store): RawBlobStore => rawStore(r2Writer(bucket));

function r2Writer(bucket: R2Store): BlobStore {
  return {
    async put(key, body, contentType) {
      await bucket.put(key, body, { httpMetadata: { contentType } });
    },
    async get(key) {
      const object = await bucket.get(key);
      return object?.body ?? null;
    },
    has: async (key) => (await bucket.head(key)) !== null,
    delete: (key) => bucket.delete(key),
  };
}

const SAFE_SEGMENT = /^[\w.-]+$/;

/** One segment of a key: word characters, dots and dashes, never `.` or `..`. */
const safeSegment = (s: string) => SAFE_SEGMENT.test(s) && s !== "." && s !== "..";

function scopedKey(orgId: string, key: string): string {
  if (!safeSegment(orgId)) throw new Error(`unsafe org id: ${orgId}`);
  if (!key.split("/").every(safeSegment)) throw new Error(`unsafe blob key: ${key}`);
  return `orgs/${orgId}/${key}`;
}

/** The sweep's view of one org's blobs: keys are as `orgBlobs` takes them, without the org prefix. */
export function orgSweepBlobs(raw: RawSweepStore, orgId: string): SweepBlobStore {
  const store = sweepWriterOf(raw);
  const prefix = scopedKey(orgId, "x").slice(0, -1);
  return {
    ...scoped(store, orgId),
    async list(dir) {
      const found = await store.list(scopedKey(orgId, dir));
      return found.map(({ key, ...o }) => Object.assign(o, { key: key.slice(prefix.length) }));
    },
    async listPage(dir) {
      const page = await store.listPage(scopedKey(orgId, dir));
      const blobs = page.blobs.map(({ key, ...o }) =>
        Object.assign(o, { key: key.slice(prefix.length) }),
      );
      return { blobs, more: page.more };
    },
    deleteMany: (keys) => store.deleteMany(keys.map((key) => scopedKey(orgId, key))),
  };
}

/**
 * Every blob `orgId` has, the whole `orgs/<orgId>/` prefix, for the purge of a deleted org. Keys are
 * the store's own; a delete of one outside the prefix is refused.
 */
export function wholeOrgBlobs(raw: RawSweepStore, orgId: string) {
  const store = sweepWriterOf(raw);
  const dir = scopedKey(orgId, "x").slice(0, -2);
  return {
    list: () => store.list(dir),
    listPage: () => store.listPage(dir),
    deleteMany: async (keys: string[]) => {
      const outside = keys.find((key) => !key.startsWith(`${dir}/`));
      if (outside !== undefined) throw new Error(`not a blob of org ${orgId}: ${outside}`);
      await store.deleteMany(keys);
    },
  };
}

/** Every key lands under `orgs/<orgId>/`; a key that could climb out of it is refused. */
export const orgBlobs = (raw: RawBlobStore, orgId: string): BlobStore =>
  scoped(writerOf(raw), orgId);

function scoped(store: BlobStore, orgId: string): BlobStore {
  const key = (k: string) => scopedKey(orgId, k);
  return {
    put: (k, body, contentType) => store.put(key(k), body, contentType),
    get: (k) => store.get(key(k)),
    has: (k) => store.has(key(k)),
    delete: (k) => store.delete(key(k)),
  };
}

/** The database size alert's daily marker, under the operator's `ops/`, outside every org's prefix. */
const sizeAlertKey = (day: string) => `ops/size-alert/${day}`;

/** Whether the size alert went out on a day, and marking that it did: the one operator write. */
export function sizeAlertMarks(raw: RawBlobStore) {
  const store = writerOf(raw);
  return {
    sent: (day: string) => store.has(sizeAlertKey(day)),
    mark: (day: string) => store.put(sizeAlertKey(day), new ArrayBuffer(0), "text/plain"),
  };
}
