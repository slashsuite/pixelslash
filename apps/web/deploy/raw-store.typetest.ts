/**
 * Type tests, checked by `tsc` and never run: a script under `deploy` gets the same raw store as the
 * Worker, so it cannot write or delete on the whole bucket either. See
 * `src/storage/raw-store.typetest.ts`, whose reasoning covers every spelling of a write.
 */
import type { RawSweepStore } from "../src/storage/blobs.ts";

type Has<T, K extends PropertyKey> = K extends keyof T ? true : false;

export const deployScriptCannotWrite: [
  Has<RawSweepStore, "put">,
  Has<RawSweepStore, "delete">,
  Has<RawSweepStore, "deleteMany">,
] = [false, false, false];
