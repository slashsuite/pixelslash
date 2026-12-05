import { drizzle } from "drizzle-orm/d1";
import { expect, onTestFinished, test } from "vitest";
import { d1Db, seededStore } from "#/test/store";
import { buildsSince } from "./plan-limits";
import { changedShotsIn } from "./usage";

/**
 * Rows read by the two counts a new build pays for under a plan (`refuseOverPlan`), as local D1
 * counts them (`meta.rows_read`, which hosted D1 bills). Both must read about one row per build,
 * never one per shot: the fixture holds three projects, 30 builds today and 60 earlier in the month,
 * and 3,000 shots, about a third of them changed.
 */

const DAY = new Date("2026-12-15T00:00:00Z");
const MONTH = new Date("2026-12-01T00:00:00Z");
const NOW = new Date("2026-12-15T12:00:00Z");

/** A method read off a statement or the binding, called with its own receiver. */
type Member = (...args: unknown[]) => unknown;
const isMember = (member: unknown): member is Member => typeof member === "function";

/** The binding with every statement's `rows_read` added up; a read sent through `raw()` runs as `all()`. */
function reading(d1: D1Database, tally: { rows: number }): D1Database {
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, prop) {
        if (prop === "bind") return (...values: unknown[]) => wrap(target.bind(...values));
        if (prop === "all" || prop === "raw")
          return async () => {
            const result = await target.all();
            tally.rows += result.meta.rows_read;
            return prop === "all" ? result : result.results.map((row) => Object.values(row));
          };
        const member: unknown = Reflect.get(target, prop, target);
        return isMember(member) ? member.bind(target) : member;
      },
    });
  return new Proxy(d1, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => wrap(target.prepare(sql));
      const member: unknown = Reflect.get(target, prop, target);
      return isMember(member) ? member.bind(target) : member;
    },
  });
}

const BUILD_COLUMNS =
  "builds (id, project_id, commit_sha, branch, status, created_at, changed_shots)";
const SHOT_COLUMNS =
  "snapshots (id, build_id, name, platform, browser, viewport, theme, env_fingerprint, image_key, diff_status)";

/**
 * The fixture's rows as SQL values: 90 builds over the projects, the first 30 today and the rest
 * earlier in the month, each holding 34 shots of which every third is changed, to 3,000 shots in
 * all; the shots in statements of 500. `changed` is how many of them are.
 */
function monthOf(projects: string[]) {
  const shots = Array.from({ length: 3000 }, (_, n) => ({
    n,
    build: Math.floor(n / 34),
    status: (n % 34) % 3 === 0 ? "changed" : "unchanged",
  }));
  const changedOf = (build: number) =>
    shots.filter((shot) => shot.build === build && shot.status === "changed").length;
  const builds = Array.from({ length: 90 }, (_, b) => {
    const at = b < 30 ? NOW.getTime() - b * 60_000 : MONTH.getTime() + b * 3_600_000;
    return `('b${b}', '${projects[b % projects.length] ?? ""}', 'abc', 'feat', 'changes', ${at}, ${changedOf(b)})`;
  });
  const values = shots.map(
    (shot) =>
      `('s${shot.n}', 'b${shot.build}', 'p${shot.n}', 'web', 'chromium', '1280x720', 'light', 'fp', 'k${shot.n}', '${shot.status}')`,
  );
  return {
    builds: builds.join(","),
    shots: Array.from({ length: 6 }, (_, i) => values.slice(i * 500, i * 500 + 500).join(",")),
    changed: shots.filter((shot) => shot.status === "changed").length,
  };
}

test("a new build's plan counts read one row per build, not per shot", async () => {
  const local = await d1Db();
  onTestFinished(() => local.dispose());
  const { org, projects } = await seededStore({ db: local.db, projects: ["a", "b", "c"] });
  const month = monthOf(projects.map((project) => project.id));
  await local.d1.batch([
    local.d1.prepare(`INSERT INTO ${BUILD_COLUMNS} VALUES ${month.builds}`),
    ...month.shots.map((values) =>
      local.d1.prepare(`INSERT INTO ${SHOT_COLUMNS} VALUES ${values}`),
    ),
  ]);

  const tally = { rows: 0 };
  const db = drizzle(reading(local.d1, tally));
  expect(await buildsSince(db, org.id, DAY)).toBe(30);
  const today = tally.rows;
  tally.rows = 0;
  expect((await changedShotsIn(db, MONTH, org.id)).get(org.id)).toBe(month.changed);
  const monthRows = tally.rows;
  // Measured: 35 rows for the day's 30 builds and 96 for the month's 90; about one per build, with room
  // for the org, the projects and the index steps. Counting the shots instead read about 9,700.
  expect(today).toBeLessThanOrEqual(40);
  expect(monthRows).toBeLessThanOrEqual(120);
}, 120_000);
