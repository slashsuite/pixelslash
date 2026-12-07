import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, test } from "vitest";
import { memoryD1, testDb } from "#/test/store";
import type { Db } from "./db";
import { orgPlanRows } from "./org-plans";
import { createOrg, createProject } from "./orgs";
import { type DiffStatus, builds, orgs, snapshots } from "./schema";
import { finishRun } from "./verdict";
import {
  changedShotsIn,
  dayAfter,
  dayStartOf,
  monthStartOf,
  usageByOrg,
  usageForOrg,
} from "./usage";
import { signInGithubUser } from "./users";

const DECEMBER = new Date("2026-12-01T00:00:00Z");

type Shot = { diffStatus?: DiffStatus; carried?: boolean; mainDiffStatus?: DiffStatus };

/** A build of the project created at `at`, holding one `snapshots` row per shot. */
async function build(
  db: Db,
  {
    projectId,
    at,
    status = "passed",
    changedShots = null,
  }: {
    projectId: string;
    at: Date;
    status?: "uploading" | "passed" | "processing";
    changedShots?: number | null;
  },
  shots: Shot[],
) {
  const buildId = crypto.randomUUID();
  await db.insert(builds).values({
    id: buildId,
    projectId,
    commitSha: "abc",
    branch: "feat/x",
    status,
    createdAt: at,
    changedShots,
  });
  if (shots.length === 0) return buildId;
  await db.insert(snapshots).values(
    shots.map((s, i) => ({
      id: crypto.randomUUID(),
      buildId,
      name: `page-${i}`,
      platform: "web",
      browser: "chromium",
      viewport: "1280x720",
      theme: "light",
      envFingerprint: "fp",
      imageKey: `builds/${buildId}/${i}.png`,
      diffStatus: s.diffStatus ?? null,
      carriedFrom: s.carried ? crypto.randomUUID() : null,
      mainDiffStatus: s.mainDiffStatus ?? null,
    })),
  );
  return buildId;
}

/** A store that counts the statements one piece of work sends, and only those. */
function countingDb() {
  const seen = { on: false, n: 0 };
  const db = testDb(() => {
    if (seen.on) seen.n += 1;
  });
  const statementsOf = async (work: () => Promise<unknown>) => {
    seen.n = 0;
    seen.on = true;
    try {
      await work();
    } finally {
      seen.on = false;
    }
    return seen.n;
  };
  return { db, statementsOf };
}

let githubId = 0;

async function orgWithProject(db: Db, name: string) {
  githubId += 1;
  const user = await signInGithubUser(db, {
    githubId,
    login: `user-${githubId}`,
    name: null,
    avatarUrl: null,
  });
  const org = await createOrg(db, user.id, name);
  const project = await createProject(db, user.id, org.id, "web");
  return { orgId: org.id, projectId: project.id };
}

describe("an org's usage in a UTC month", () => {
  test("the month starts at the first, UTC", () => {
    expect(monthStartOf(new Date("2026-12-31T23:59:59Z"))).toEqual(DECEMBER);
    expect(monthStartOf(new Date("2026-12-01T00:00:00Z"))).toEqual(DECEMBER);
  });

  test("the day starts at midnight, UTC, and the next one a day on, across a month and a year", () => {
    const day = dayStartOf(new Date("2026-12-31T23:59:59.999Z"));
    expect(day).toEqual(new Date("2026-12-31T00:00:00Z"));
    expect(dayAfter(day)).toEqual(new Date("2027-01-01T00:00:00Z"));
  });

  test("a build's changed shots are the count its run stored, else its own changed shots", async () => {
    const db = testDb();
    const { orgId, projectId } = await orgWithProject(db, "Stored");
    // The stored count stands, whatever rows the build holds.
    await build(db, { projectId, at: DECEMBER, changedShots: 7 }, [{ diffStatus: "changed" }]);
    // Decided before the column: its changed shots are counted.
    await build(db, { projectId, at: DECEMBER }, [
      { diffStatus: "changed" },
      { diffStatus: "changed" },
      { diffStatus: "new" },
    ]);
    expect((await changedShotsIn(db, DECEMBER, orgId)).get(orgId)).toBe(9);
    expect((await usageForOrg(db, orgId, DECEMBER)).changedShots).toBe(9);
  });

  test("a diff run stores how many of its build's shots it found changed", async () => {
    const db = testDb();
    const { projectId } = await orgWithProject(db, "Run");
    const id = await build(db, { projectId, at: DECEMBER, status: "processing" }, [
      { diffStatus: "changed" },
      { diffStatus: "changed" },
      { diffStatus: "unchanged" },
    ]);
    const startedAt = new Date("2026-12-01T00:00:01Z");
    await db.update(builds).set({ processingStartedAt: startedAt }).where(eq(builds.id, id));
    expect(await finishRun(db, id, startedAt)).toBe("changes");
    const [row] = await db.select().from(builds).where(eq(builds.id, id));
    expect(row?.changedShots).toBe(2);
  });

  test("counts the month's builds, their shots and the changed ones, and nothing else", async () => {
    const db = testDb();
    const { orgId, projectId } = await orgWithProject(db, "Real");
    // Either side of the boundary: the last millisecond of November, and the first of January.
    await build(db, { projectId: projectId, at: new Date("2026-11-30T23:59:59.999Z") }, [
      { diffStatus: "changed" },
    ]);
    await build(db, { projectId: projectId, at: new Date("2027-01-01T00:00:00Z") }, [
      { diffStatus: "changed" },
    ]);
    await build(db, { projectId: projectId, at: DECEMBER }, [
      { diffStatus: "changed" },
      { diffStatus: "new" },
      // Carried from main: unchanged against the branch's last build, so not changed here.
      { diffStatus: "unchanged", carried: true, mainDiffStatus: "changed" },
      // Removed: a marker the diff wrote, not a shot.
      { diffStatus: "removed" },
    ]);
    await build(db, { projectId: projectId, at: new Date("2026-12-31T23:59:59.999Z") }, [
      { diffStatus: "changed" },
    ]);
    // Never delivered.
    await build(db, { projectId, at: DECEMBER, status: "uploading" }, [{ diffStatus: "changed" }]);

    expect(await usageForOrg(db, orgId, DECEMBER)).toEqual({
      builds: 2,
      shots: 4,
      changedShots: 2,
    });
  });

  test("a smoke org is not counted, and an org with no build reads zero", async () => {
    const db = testDb();
    const smoke = await orgWithProject(db, "Smoke");
    await db.update(orgs).set({ isSmoke: true }).where(eq(orgs.id, smoke.orgId));
    await build(db, { projectId: smoke.projectId, at: DECEMBER }, [{ diffStatus: "changed" }]);
    const quiet = await orgWithProject(db, "Quiet");

    expect(await usageForOrg(db, smoke.orgId, DECEMBER)).toEqual({
      builds: 0,
      shots: 0,
      changedShots: 0,
    });
    expect(await usageForOrg(db, quiet.orgId, DECEMBER)).toEqual({
      builds: 0,
      shots: 0,
      changedShots: 0,
    });
    expect(await usageByOrg(db, DECEMBER)).toEqual(new Map());
  });

  test("each org is counted apart", async () => {
    const db = testDb();
    const a = await orgWithProject(db, "A");
    const b = await orgWithProject(db, "B");
    await build(db, { projectId: a.projectId, at: DECEMBER }, [{ diffStatus: "changed" }]);
    await build(db, { projectId: b.projectId, at: DECEMBER }, [
      { diffStatus: "unchanged" },
      { diffStatus: "new" },
    ]);
    await build(db, { projectId: b.projectId, at: DECEMBER }, []);

    const usage = await usageByOrg(db, DECEMBER);
    expect(usage.get(a.orgId)).toEqual({ builds: 1, shots: 1, changedShots: 1 });
    expect(usage.get(b.orgId)).toEqual({ builds: 2, shots: 2, changedShots: 0 });
  });

  test("the operator's list reads the same number of queries for one org as for several", async () => {
    const { db, statementsOf } = countingDb();
    const first = await orgWithProject(db, "First");
    await build(db, { projectId: first.projectId, at: DECEMBER }, [{ diffStatus: "changed" }]);
    expect(await orgPlanRows(db, DECEMBER)).toHaveLength(1);
    const one = await statementsOf(() => orgPlanRows(db, DECEMBER));
    await inOrder(["Second", "Third", "Fourth"], async (name) => {
      const org = await orgWithProject(db, name);
      await build(db, { projectId: org.projectId, at: DECEMBER }, [{ diffStatus: "new" }]);
      return true;
    });
    expect(await orgPlanRows(db, DECEMBER)).toHaveLength(4);

    expect(await statementsOf(() => orgPlanRows(db, DECEMBER))).toBe(one);
    expect(one).toBe(3);
  });
});

describe("the month usage read", () => {
  test("finds the month's builds through an index: every org's by date, one org's by its projects", async () => {
    const { d1 } = memoryD1();
    const sent: string[] = [];
    const db = drizzle(d1, {
      logger: {
        logQuery: (query) => {
          sent.push(query);
        },
      },
    });
    /** How SQLite looks up `builds` by date in each statement `usageByOrg` sends. */
    const lookups = async (orgId?: string) => {
      sent.length = 0;
      await usageByOrg(db, DECEMBER, orgId);
      return Promise.all(
        sent.map(async (query) => {
          const { results } = await d1
            .prepare(`EXPLAIN QUERY PLAN ${query}`)
            .all<{ detail: string }>();
          return results.map((r) => r.detail).filter((d) => /^\w+ builds .*created_at/.test(d));
        }),
      );
    };

    const byDate = "SEARCH builds USING INDEX builds_created_idx (created_at>? AND created_at<?)";
    expect(await lookups()).toEqual([[byDate], [byDate]]);
    const byProject =
      "SEARCH builds USING INDEX builds_project_idx (project_id=? AND created_at>? AND created_at<?)";
    expect(await lookups("o1")).toEqual([[byProject], [byProject]]);
  });
});

/** The migrations in order, and a fresh database to apply them to. */
function migrations() {
  const dir = join(import.meta.dirname, "../../drizzle");
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .toSorted();
  const sqlite = new DatabaseSync(":memory:");
  const apply = (f: string) => {
    for (const stmt of readFileSync(join(dir, f), "utf8").split("--> statement-breakpoint"))
      sqlite.exec(stmt);
  };
  return { files, sqlite, apply };
}

describe("the changed shots column", () => {
  test("a build that existed before the migration reads no stored count", () => {
    const { files, sqlite, apply } = migrations();
    const at = files.findIndex((f) => f.startsWith("0051_"));
    expect(at).toBeGreaterThan(0);
    for (const f of files.slice(0, at)) apply(f);
    sqlite.exec("INSERT INTO orgs (id, name, created_at) VALUES ('o', 'O', 0)");
    sqlite.exec("INSERT INTO projects (id, org_id, name, created_at) VALUES ('p', 'o', 'web', 0)");
    sqlite.exec(
      "INSERT INTO builds (id, project_id, commit_sha, branch, status, created_at) VALUES ('before', 'p', 'abc', 'main', 'passed', 0)",
    );
    for (const f of files.slice(at)) apply(f);

    expect(sqlite.prepare("SELECT changed_shots FROM builds WHERE id = 'before'").get()).toEqual({
      changed_shots: null,
    });
  });
});

describe("the plan column", () => {
  test("an org that existed before the migration reads no plan", () => {
    const { files, sqlite, apply } = migrations();
    const at = files.findIndex((f) => f.startsWith("0050_"));
    expect(at).toBeGreaterThan(0);
    for (const f of files.slice(0, at)) apply(f);
    sqlite.exec("INSERT INTO orgs (id, name, created_at) VALUES ('before', 'Before', 0)");
    for (const f of files.slice(at)) apply(f);

    expect(sqlite.prepare("SELECT plan FROM orgs WHERE id = 'before'").get()).toEqual({
      plan: null,
    });
  });
});
