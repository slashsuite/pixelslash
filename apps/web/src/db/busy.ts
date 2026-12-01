/**
 * The self-host's D1 is a SQLite file, and another process can hold its write lock for a moment:
 * a deploy's `wrangler d1 migrations apply`, or `d1 execute`. SQLite then answers SQLITE_BUSY at
 * once instead of waiting, and a diff run that meets it would end its build `errored` on the first
 * busy (PS-228: a deploy during an upload errored the build). A busy statement did not run, so it
 * is safe to run again. Cloudflare's D1 does not lock like this, and the wrapper costs it nothing.
 */

/** Waits between tries, ms: five tries in all, and a lock held longer than this is a real failure. */
const BUSY_BACKOFF_MS = [25, 50, 100, 200];

const isBusy = (e: unknown): boolean => /SQLITE_BUSY|database is locked/i.test(String(e));

async function whileBusy<T>(run: () => T | Promise<T>): Promise<T> {
  const attempt = async (tried: number): Promise<T> => {
    const wait = BUSY_BACKOFF_MS[tried];
    if (wait === undefined) return run();
    try {
      return await run();
    } catch (e) {
      if (!isBusy(e)) throw e;
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
    return attempt(tried + 1);
  };
  return attempt(0);
}

const RETRIED = new Set<string | symbol>(["run", "all", "raw", "first"]);

/** A method read off a statement or the binding, called with its own receiver. */
type Member = (...args: unknown[]) => unknown;
const isMember = (member: unknown): member is Member => typeof member === "function";

/**
 * The binding with every statement tried again while the database is locked. Wrap it where the
 * `Db` is made, so every query, the diff and finalize path included, rides out a short lock. A
 * statement and a `batch` are retried: a batch is one transaction, so a busy one ran none of its
 * statements. `exec` is not: replaying a multi-statement `exec` after a busy partway through would
 * run its first statements twice.
 */
export function retryBusy(d1: D1Database): D1Database {
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, prop) {
        if (prop === "bind") return (...values: unknown[]) => wrap(target.bind(...values));
        const member: unknown = Reflect.get(target, prop, target);
        if (!isMember(member)) return member;
        if (RETRIED.has(prop))
          return (...args: unknown[]) => whileBusy(() => member.apply(target, args));
        return member.bind(target);
      },
    });
  return new Proxy(d1, {
    get(target, prop) {
      if (prop === "prepare") return (query: string) => wrap(target.prepare(query));
      if (prop === "batch")
        return (statements: D1PreparedStatement[]) => whileBusy(() => target.batch(statements));
      const member: unknown = Reflect.get(target, prop, target);
      return isMember(member) ? member.bind(target) : member;
    },
  });
}
