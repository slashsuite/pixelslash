import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, onTestFinished, test } from "vitest";
import { memoryStore } from "#/api/test-support";
import { eq } from "drizzle-orm";
import { type Uploads, diffFinalised, sha, upload } from "#/diff/test-builds";
import { RED, shot } from "#/diff/test-shots";
import { orgBlobs } from "#/storage/blobs";
import { retryBusy } from "./busy";
import type { Build } from "./builds";
import type { Db } from "./db";
import { countBuilds } from "./build-counts";
import { buildView } from "./review";
import { builds } from "./schema";
import { unchangedShots } from "./schema-unchanged-shots";
import { d1Db, seededStore } from "#/test/store";

/**
 * Rows written per uploaded build, as D1 counts them (`meta.rows_written`, which counts each index
 * entry a statement writes as a row). The hosted D1 is billed on that number, and one day of a
 * busy CI used the whole free tier, so a change that adds writes per shot fails here. The fixture
 * is fixed, so the numbers compare across runs; `apps/web/README.md`, "Rows written per build",
 * keeps them.
 */

type Tally = { rows: number; byStatement: Map<string, number> };

/** The statement's verb and table, and an update's first column, so a breakdown names what wrote. */
function label(sql: string): string {
  const flat = sql.replace(/\s+/g, " ").trim().toLowerCase();
  const verb = flat.match(/^(insert into|update|delete from) "?(\w+)"?/);
  if (!verb) return "other";
  const column = verb[1] === "update" ? flat.match(/ set "?(\w+)"?/)?.[1] : undefined;
  return [verb[1], verb[2], column && `(${column})`].filter(Boolean).join(" ");
}

/** What a counted statement wraps, read back when a batch sends it (through `retryBusy`'s proxy). */
const INNER = Symbol("counted statement");
type Inner = { statement: D1PreparedStatement; sql: string };
const isInner = (x: unknown): x is Inner => typeof x === "object" && x !== null && "sql" in x;
function inner(s: D1PreparedStatement): Inner | undefined {
  const found: unknown = Reflect.get(s, INNER);
  return isInner(found) ? found : undefined;
}

/** A method read off a statement or the binding, called with its own receiver. */
type Member = (...args: unknown[]) => unknown;
const isMember = (member: unknown): member is Member => typeof member === "function";

/**
 * The binding with every statement's `rows_written` added to `tally`. `raw()` returns no meta, so
 * a write sent through it (a `returning`) runs as `all()`, mapped to rows the way drizzle maps a
 * batch's results.
 */
function counting(d1: D1Database, tally: Tally): D1Database {
  const add = (sql: string, meta: { rows_written?: number } | undefined) => {
    const n = meta?.rows_written ?? 0;
    tally.rows += n;
    if (n) tally.byStatement.set(label(sql), (tally.byStatement.get(label(sql)) ?? 0) + n);
  };
  const wrap = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, prop) {
        if (prop === INNER) return { statement: target, sql };
        if (prop === "bind") return (...values: unknown[]) => wrap(target.bind(...values), sql);
        if (prop === "run" || prop === "all")
          return async () => {
            const result = await target[prop]();
            add(sql, result.meta);
            return result;
          };
        if (prop === "raw")
          return async () => {
            if (/^\s*select/i.test(sql)) return target.raw();
            const result = await target.all();
            add(sql, result.meta);
            return result.results.map((row) => Object.values(row));
          };
        if (prop === "first") throw new Error("first() is not counted");
        const member: unknown = Reflect.get(target, prop, target);
        return isMember(member) ? member.bind(target) : member;
      },
    });
    return proxy;
  };

  return new Proxy(d1, {
    get(target, prop) {
      if (prop === "prepare") return (query: string) => wrap(target.prepare(query), query);
      if (prop === "batch")
        return async (statements: D1PreparedStatement[]) => {
          const found = statements.map(inner);
          const results = await target.batch(found.map((s, i) => s?.statement ?? statements[i]!));
          results.forEach((result, i) => add(found[i]?.sql ?? "batch", result.meta));
          return results;
        };
      const member: unknown = Reflect.get(target, prop, target);
      return isMember(member) ? member.bind(target) : member;
    },
  });
}

const SHOTS = 100;
const name = (i: number) => `s${String(i).padStart(3, "0")}`;
const white = shot();
const red = shot({ blocks: [{ x: 8, y: 8, w: 16, h: 12, rgb: RED }] });
/** Build (a): every shot new. */
const first = Array.from({ length: SHOTS }, (_, i) => ({ name: name(i), png: white }));
/**
 * Builds (b) and (c): 50 unchanged, 40 changed, 10 new (and so 10 of (a)'s gone). The unchanged
 * ones go by hash, as the CLI sends an image the project holds.
 */
const mix = [
  ...Array.from({ length: 50 }, (_, i) => ({ name: name(i), png: white, held: true })),
  ...Array.from({ length: 40 }, (_, i) => ({ name: name(50 + i), png: red })),
  ...Array.from({ length: 10 }, (_, i) => ({ name: `n${String(i).padStart(3, "0")}`, png: white })),
];

/** The diff's clock never moves, so a slow runner cannot run its budget out (as in d1-limits). */
const frozen = { now: () => 0 };

/**
 * The most rows each build may write, as measured. Before the cuts (`apps/web/README.md`, "Rows
 * written per build"): (a) 1,008, (b) 1,078, (c) 1,068. A change that raises one fails here; one
 * that lowers it lowers the number.
 */
const LIMIT = { a: 708, b: 568, c: 558 };

/** The test's own local D1, its writes tallied, and the images it stored; disposed when the test ends. */
async function world() {
  const tally: Tally = { rows: 0, byStatement: new Map() };
  /** The images a build stored, and their bytes: each is stored once per org, under its hash. */
  const images = { puts: 0, bytes: 0 };
  const local = await d1Db();
  onTestFinished(() => local.dispose());
  const { db, org, project } = await seededStore<Db>({
    db: drizzle(retryBusy(counting(local.d1, tally))),
  });
  const scoped = orgBlobs(memoryStore().store, org.id);
  const ctx: Uploads = {
    db,
    projectId: project.id,
    scoped: {
      ...scoped,
      put: async (key, body, type) => {
        if (key.startsWith("images/") && body instanceof ArrayBuffer) {
          images.puts += 1;
          images.bytes += body.byteLength;
        }
        await scoped.put(key, body, type);
      },
    },
  };

  async function counted<T>(run: () => Promise<T>) {
    tally.rows = 0;
    tally.byStatement.clear();
    images.puts = 0;
    images.bytes = 0;
    const value = await run();
    const breakdown = [...tally.byStatement].map(([k, v]) => `${k}: ${v}`).join(", ");
    const stored = { ...images };
    return { value, rows: tally.rows, byStatement: new Map(tally.byStatement), breakdown, stored };
  }

  async function measured(spec: Parameters<typeof upload>[1]) {
    const { value: build, ...rest } = await counted(() => upload(ctx, spec, frozen));
    return { build, ...rest };
  }

  /** Finalise a finished build again, as a retry of an errored one does: everything it holds stands. */
  async function again(build: Build) {
    await ctx.db.update(builds).set({ status: "errored" }).where(eq(builds.id, build.id));
    return counted(() => diffFinalised(ctx, { ...build, status: "errored" }, frozen));
  }

  /** Builds (a), (b) and (c), each measured. */
  async function threeBuilds() {
    const a = await measured({ branch: "main", commit: sha(1), shots: first });
    const b = await measured({ branch: "main", commit: sha(2), ancestors: [sha(1)], shots: mix });
    const c = await measured({ branch: "feat", commit: sha(3), mergeBase: sha(1), shots: mix });
    return { a, b, c };
  }

  return { ctx, measured, again, threeBuilds };
}

/** The rows written by updates of shot rows: what a run that changes nothing should send none of. */
const shotUpdates = (byStatement: Map<string, number>) =>
  [...byStatement].filter(([k]) => k.startsWith("update snapshots"));

describe(`rows written per build of ${SHOTS} shots, on a local D1`, () => {
  test("each build writes no more rows than its limit", async () => {
    const { a, b, c } = await (await world()).threeBuilds();
    expect(a.build.status).toBe("passed");
    expect(b.build.status).toBe("passed");
    expect(c.build.status).toBe("changes");
    const stored = (m: typeof a) => `${m.stored.puts} images, ${m.stored.bytes} bytes`;
    process.stderr.write(
      `\nrows written per build (${SHOTS} shots):\n` +
        `  (a) first main build:  ${a.rows}, ${stored(a)}  (${a.breakdown})\n` +
        `  (b) second main build: ${b.rows}, ${stored(b)}  (${b.breakdown})\n` +
        `  (c) branch build:      ${c.rows}, ${stored(c)}  (${c.breakdown})\n`,
    );
    // Two distinct images in all (white and red): each is stored once, by the first build to send it.
    expect([a.stored.puts, b.stored.puts, c.stored.puts]).toEqual([1, 1, 0]);
    // D1 reports the count locally: a zero would make every limit below pass for nothing.
    expect(a.rows).toBeGreaterThan(SHOTS);
    expect(a.rows).toBeLessThanOrEqual(LIMIT.a);
    expect(b.rows).toBeLessThanOrEqual(LIMIT.b);
    expect(c.rows).toBeLessThanOrEqual(LIMIT.c);
  }, 120_000);

  // The own diff, the diff against main, the open change carried from main, the default branch's
  // accept and the stale mark each write a shot only when its value moves.
  test("a build finalised again, with nothing moved, updates no shot row", async () => {
    const { again, threeBuilds } = await world();
    const { b, c } = await threeBuilds();
    // A run drops its removed markers and writes them again (`clearMarkers`), so on the default
    // branch the 10 markers, new rows, are accepted again; no shot that was already accepted is.
    const expected = new Map([
      [b.build, [["update snapshots (review_state)", 10]]],
      [c.build, []],
    ]);
    await inOrder([...expected], async ([build, writes]) => {
      const run = await again(build);
      expect(run.value.status).toBe(build.status);
      expect(shotUpdates(run.byStatement)).toEqual(writes);
      return true;
    });
  }, 120_000);

  // An unchanged shot is an `unchanged_shots` entry on its pick: no row, no image, no measurement.
  test("the same shots sent again by hash write entries, not rows", async () => {
    const { ctx, measured } = await world();
    const again = first.map((s) => ({ ...s, held: true }));
    await measured({ branch: "main", commit: sha(1), shots: first });
    const b = await measured({ branch: "main", commit: sha(2), ancestors: [sha(1)], shots: again });
    process.stderr.write(`\n  (d) the same ${SHOTS} again: ${b.rows}  (${b.breakdown})\n`);
    expect(b.byStatement.get("insert into snapshots")).toBeUndefined();
    expect(b.stored.puts).toBe(0);
    const entries = (build: Build) =>
      ctx.db.select().from(unchangedShots).where(eq(unchangedShots.buildId, build.id));
    expect(await entries(b.build)).toHaveLength(SHOTS);
    // Three per shot (the entry, its key and its base's index); the build's own row writes 8 more.
    const perShot = [...b.byStatement].filter(([k]) => /snapshots|unchanged_shots/.test(k));
    expect(perShot.reduce((n, [, v]) => n + v, 0)).toBeLessThanOrEqual(3 * SHOTS);
    expect(b.rows).toBeLessThanOrEqual(3 * SHOTS + 8);
    const listed = async (build: Build) => {
      const view = await buildView(ctx.db, ctx.projectId, build.id);
      return view.snapshots.map((s) => s.diffStatus);
    };
    expect(b.build.status).toBe("passed");
    expect(await listed(b.build)).toEqual(Array.from({ length: SHOTS }, () => "unchanged"));
    expect((await countBuilds(ctx.db, [b.build.id])).get(b.build.id)?.unchanged).toBe(SHOTS);
    // A third build picks (b)'s shots, which are entries: each still resolves to a row with pixels.
    const c = await measured({ branch: "main", commit: sha(3), ancestors: [sha(2)], shots: again });
    expect(c.build.status).toBe("passed");
    expect(await entries(c.build)).toHaveLength(SHOTS);
    expect(await listed(c.build)).toEqual(Array.from({ length: SHOTS }, () => "unchanged"));
  }, 120_000);
});
