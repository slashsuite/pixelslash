/**
 * Type tests, checked by `tsc` and never run. A raw store (what `server/env.ts` hands out for the
 * whole bucket) must have no way to write: each const below is typed by a question about the types,
 * and holds the answer it must have, so `tsc` fails the day the answer changes. A write spelled any
 * other way (the store under another name, a call split over two lines, `store["put"]`,
 * `const { put } = store`) is still a lookup of the same property, so one assertion per method
 * covers every spelling. `deploy/raw-store.typetest.ts` holds the same for a script under `deploy`.
 */
import type { blobStore, sweepStore } from "#/server/env";
import type { BlobStore, RawBlobStore, RawSweepStore, SweepBlobStore } from "./blobs";

/** Whether `T` has a property `K`. */
type Has<T, K extends PropertyKey> = K extends keyof T ? true : false;

/** Whether a value of type `A` may be used where a `B` is asked for. */
type Fits<A, B> = [A] extends [B] ? true : false;

type Blob = ReturnType<typeof blobStore>;
type Sweep = ReturnType<typeof sweepStore>;

export const rawStoreCannotWrite: [
  Has<Blob, "put">,
  Has<Blob, "delete">,
  Has<Blob, "deleteMany">,
  Has<Sweep, "put">,
  Has<Sweep, "delete">,
  Has<Sweep, "deleteMany">,
] = [false, false, false, false, false, false];

/** The reads stay, so the assertions above are about a real store and not an empty type. */
export const rawStoreReads: [Has<Blob, "get">, Has<Blob, "has">, Has<Sweep, "list">] = [
  true,
  true,
  true,
];

/** Only `rawStore` makes a raw store, so a writable one cannot pose as one. */
export const writableCannotPoseAsRaw: [
  Fits<BlobStore, RawBlobStore>,
  Fits<SweepBlobStore, RawSweepStore>,
] = [false, false];
