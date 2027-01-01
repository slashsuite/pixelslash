import { rawStore, type RawSweepStore, type SweepBlobStore } from "../../src/storage/blobs";
import {
  activate,
  BlobBusy,
  find,
  lease,
  list,
  remove,
  replace,
  transaction,
  Uncertain,
  type Mode,
} from "./blob-index";
import { check, privateEntry, reclaim, stage, stream, verify, type Readers } from "./blob-files";

type Operation = "put" | "delete";
type Options = {
  root: string;
  mode: Mode;
  now?: () => number;
  diagnostic?: (event: { code: "cleanup-deferred"; operation: Operation }) => void;
};
function validateKey(key: string) {
  check(!key.includes("\0"));
  if (key.startsWith("ops/size-alert/")) {
    const day = key.slice("ops/size-alert/".length);
    check(/^[\w.-]+$/.test(day) && day !== "." && day !== "..");
  }
}

function lifecycle(dispose: () => void) {
  const active = new Set<Promise<unknown>>();
  const controller = new AbortController();
  const readers: Readers = new Set();
  let closing: Promise<void> | undefined;
  function close() {
    if (!closing) {
      closing = Promise.resolve().then(async () => {
        await Promise.allSettled(active);
        dispose();
      });
      controller.abort(new Error("Blob store closed"));
      for (const stop of readers) stop();
    }
    return closing;
  }
  async function run<T>(work: () => Promise<T>) {
    controller.signal.throwIfAborted();
    const pending = Promise.resolve().then(work);
    active.add(pending);
    try {
      return await pending;
    } finally {
      active.delete(pending);
    }
  }
  return { run, readers, close, signal: controller.signal };
}
function session(options: Options) {
  const { root, mode } = options;
  const { db, dir, token } = activate(root, mode);
  const life = lifecycle(() => db.close());
  const readonly = mode === "dry-run";
  const delays = mode === "maintenance" || readonly ? [] : [25, 50, 100, 200];
  async function attempt<T>(work: () => T, i = 0): Promise<T> {
    life.signal.throwIfAborted();
    try {
      return transaction(db, readonly, work);
    } catch (error) {
      if (error instanceof Uncertain) void life.close();
      const delay = delays[i];
      if (!(error instanceof BlobBusy) || delay === undefined) throw error;
      await Bun.sleep(delay);
      return attempt(work, i + 1);
    }
  }
  function guarded<T>(write: boolean, work: () => Promise<T>) {
    return life.run(async () => {
      life.signal.throwIfAborted();
      if (write && readonly) throw new Error("Read-only blob storage");
      const guard = lease(root, token, mode);
      try {
        privateEntry(dir, true);
        return await work();
      } finally {
        guard.close();
      }
    });
  }
  function cleanup(ids: string[], operation: Operation) {
    try {
      reclaim(dir, ids);
    } catch {
      try {
        options.diagnostic?.({ code: "cleanup-deferred", operation });
      } catch {
        /* Diagnostics cannot change a committed result. */
      }
    }
  }
  return { guarded, attempt, cleanup, db, dir, ...life };
}

/** The guard protects staged files. Only selection/open and mapping changes hold the index. */
export function openSelfHostBlobs(options: Options): {
  raw: RawSweepStore;
  close: () => Promise<void>;
} {
  const { guarded, attempt, db, dir, signal, cleanup, readers, close } = session(options);
  function read<T>(key: string, work: () => T) {
    return guarded(false, () => {
      validateKey(key);
      return attempt(work);
    });
  }
  async function discard(keys: string[]) {
    for (const key of keys) validateKey(key);
    async function batch(i: number): Promise<void> {
      if (i >= keys.length) return;
      const ids = await attempt(() => remove(db, keys.slice(i, i + 256)));
      cleanup(ids, "delete");
      return batch(i + 256);
    }
    return batch(0);
  }
  const store: SweepBlobStore = {
    get: (key) =>
      read(key, () => {
        const row = find(db, key);
        return row && stream(dir, row, readers);
      }),
    has: (key) =>
      read(key, () => {
        const row = find(db, key);
        if (row) verify(dir, row, false);
        return Boolean(row);
      }),
    list: (key) => read(key, () => list(db, key, false).blobs),
    listPage: (key) => read(key, () => list(db, key, true)),
    delete: (key) => guarded(true, () => discard([key])),
    deleteMany: (keys) => {
      // wholeOrgBlobs checked this array synchronously. Snapshot before yielding.
      const checked = keys.slice();
      return guarded(true, () => discard(checked));
    },
    put: (key, body, type) =>
      guarded(true, async () => {
        validateKey(key);
        const payload = await stage(dir, body, signal);
        try {
          const ids = await attempt(() => {
            const uploaded = options.now?.() ?? Date.now();
            signal.throwIfAborted();
            return replace(db, { key, type, uploaded, ...payload });
          });
          cleanup(ids, "put");
        } catch (error) {
          if (!(error instanceof Uncertain)) cleanup([payload.id], "put");
          throw error;
        }
      }),
  };
  return { raw: rawStore(store), close };
}
