import { describe, expect, test } from "vitest";
import { readExport } from "#/test/org-export";
import { testDb } from "#/test/store";
import { ForbiddenError, NotFoundError, type Db } from "./db";
import { exportOrg } from "./org-export";
import { createOrg, createProject } from "./orgs";
import { builds, flakes, members, snapshots } from "./schema";
import { diffOverrides, ignoreBoxes } from "./schema-overrides";
import { unchangedShots } from "./schema-unchanged-shots";
import { signInGithubUser } from "./users";

const profile = (githubId: number, login: string, name: string | null = null) => {
  return { githubId, login, name, avatarUrl: null };
};

const VARIANT = { platform: "web", browser: "chromium", viewport: "1280x720", theme: "light" };
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 12, minute));

/** An evidence field the export does not name, as one added later would be: it stays out. */
const UNNAMED = { maskKey: "orgs/x/mask.png" };

async function build(db: Db, projectId: string, minute: number, branch = "main") {
  const id = crypto.randomUUID();
  await db.insert(builds).values({
    id,
    projectId,
    commitSha: `sha${minute}`,
    branch,
    status: "passed",
    createdAt: at(minute),
    finishedAt: at(minute + 1),
    decidedAt: at(minute + 2),
  });
  return id;
}

async function shot(
  db: Db,
  buildId: string,
  name: string,
  extra: Partial<typeof snapshots.$inferInsert> = {},
) {
  const id = crypto.randomUUID();
  await db.insert(snapshots).values({
    id,
    buildId,
    name,
    ...VARIANT,
    envFingerprint: "fp",
    imageKey: `orgs/x/${id}.png`,
    baselineKey: `orgs/x/${id}-base.png`,
    diffKey: `orgs/x/${id}-diff.png`,
    diffStatus: "changed",
    ...extra,
  });
  return id;
}

/** Ada owns Acme with a project holding one of everything the export reads; Bob is a member. */
async function acme() {
  const db = testDb();
  const ada = await signInGithubUser(db, profile(1, "ada", "Ada L"));
  const bob = await signInGithubUser(db, profile(2, "bob"));
  const org = await createOrg(db, ada.id, "Acme & Co.");
  await db.insert(members).values({ orgId: org.id, userId: bob.id, role: "member" });
  const project = await createProject(db, ada.id, org.id, "web");
  const first = await build(db, project.id, 0);
  const base = await shot(db, first, "home", {
    diffStatus: "new",
    reviewState: "accepted",
    reviewedBy: bob.id,
    reviewedAt: at(3),
  });
  const second = await build(db, project.id, 10, "feature");
  await db.insert(unchangedShots).values({
    buildId: second,
    name: "home",
    ...VARIANT,
    baselineSnapshotId: base,
    reviewState: "accepted",
    reviewedBy: ada.id,
    reviewedAt: at(13),
  });
  const about = await shot(db, second, "about", { baselineSnapshotId: base });
  await db.insert(diffOverrides).values({
    id: crypto.randomUUID(),
    projectId: project.id,
    name: "home",
    options: { threshold: 0.2 },
    updatedBy: ada.id,
    updatedAt: at(20),
  });
  await db.insert(ignoreBoxes).values([
    {
      id: crypto.randomUUID(),
      projectId: project.id,
      name: "home",
      ...VARIANT,
      x: 1,
      y: 2,
      width: 30,
      height: 40,
      createdBy: ada.id,
      createdAt: at(21),
    },
    {
      id: crypto.randomUUID(),
      projectId: project.id,
      name: "about",
      x: 5,
      y: 5,
      width: 5,
      height: 5,
      createdBy: ada.id,
      createdAt: at(22),
      clearedBy: ada.id,
      clearedAt: at(23),
    },
  ]);
  const flake = crypto.randomUUID();
  await db.insert(flakes).values({
    id: flake,
    projectId: project.id,
    name: "about",
    ...VARIANT,
    status: "resolved",
    evidence: [
      {
        buildId: second,
        snapshotId: about,
        imageKey: "orgs/x/about.png",
        captures: [{ run: 2, key: "orgs/x/about-2.png" }],
        runs: 2,
        differed: [2],
        regions: [],
        engineVersion: "1",
        policy: "review",
        at: 7,
        ...UNNAMED,
      },
    ],
    note: "spinner",
    createdBy: bob.id,
    createdAt: at(30),
    resolvedBy: ada.id,
    resolvedAt: at(31),
    resolutionNote: "fixed the spinner",
    updatedAt: at(31),
  });
  return { db, ada, bob, org, project, first, second, base, about, flake };
}

describe("exportOrg", () => {
  test("writes the org's projects, config, flakes, builds and every shot's decision", async () => {
    const fx = await acme();
    const out = await readExport(fx.db, fx.ada.id, fx.org.id, at(59));
    const ada = { id: fx.ada.id, login: "ada", name: "Ada L" };
    const bob = { id: fx.bob.id, login: "bob", name: null };
    expect(out).toEqual({
      version: 1,
      exportedAt: at(59).toISOString(),
      org: { id: fx.org.id, name: "Acme & Co." },
      projects: [
        {
          id: fx.project.id,
          name: "web",
          githubRepo: null,
          defaultBranch: fx.project.defaultBranch,
          createdAt: fx.project.createdAt.toISOString(),
          // Read in its own test below.
          config: out.projects[0]?.config,
          flakes: [
            {
              id: fx.flake,
              name: "about",
              ...VARIANT,
              status: "resolved",
              note: "spinner",
              resolutionNote: "fixed the spinner",
              createdBy: bob,
              resolvedBy: ada,
              createdAt: at(30).toISOString(),
              resolvedAt: at(31).toISOString(),
              evidence: [
                {
                  buildId: fx.second,
                  snapshotId: fx.about,
                  captures: [{ run: 2 }],
                  runs: 2,
                  differed: [2],
                  regions: [],
                  engineVersion: "1",
                  policy: "review",
                  at: 7,
                },
              ],
            },
          ],
          builds: [
            {
              id: fx.first,
              branch: "main",
              commitSha: "sha0",
              status: "passed",
              createdAt: at(0).toISOString(),
              finishedAt: at(1).toISOString(),
              decidedAt: at(2).toISOString(),
              shots: [
                {
                  id: fx.base,
                  name: "home",
                  ...VARIANT,
                  diffStatus: "new",
                  baselineSnapshotId: null,
                  reviewState: "accepted",
                  reviewedAt: at(3).toISOString(),
                  reviewer: bob,
                },
              ],
            },
            {
              id: fx.second,
              branch: "feature",
              commitSha: "sha10",
              status: "passed",
              createdAt: at(10).toISOString(),
              finishedAt: at(11).toISOString(),
              decidedAt: at(12).toISOString(),
              shots: [
                {
                  id: fx.about,
                  name: "about",
                  ...VARIANT,
                  diffStatus: "changed",
                  baselineSnapshotId: fx.base,
                  reviewState: "pending",
                  reviewedAt: null,
                  reviewer: null,
                },
                {
                  id: `${fx.second}~${fx.base}`,
                  name: "home",
                  ...VARIANT,
                  diffStatus: "unchanged",
                  baselineSnapshotId: fx.base,
                  reviewState: "accepted",
                  reviewedAt: at(13).toISOString(),
                  reviewer: ada,
                },
              ],
            },
          ],
        },
      ],
    });
  });

  test("the config holds the override and the live ignore box, not the cleared one", async () => {
    const fx = await acme();
    const [project] = (await readExport(fx.db, fx.ada.id, fx.org.id)).projects;
    const config = JSON.stringify(project?.config);
    expect(config).toContain('"threshold":0.2');
    expect(config).toContain('"width":30');
    expect(config).not.toContain('"width":5');
  });

  test("holds no blob key and no email", async () => {
    const fx = await acme();
    const text = JSON.stringify(await readExport(fx.db, fx.ada.id, fx.org.id));
    expect(text).not.toContain("orgs/");
    expect(text).not.toMatch(/imageKey|maskKey|baselineKey|diffKey|"key"|email/);
  });

  test("a member who is not an owner is refused; a stranger and an unknown org are not found", async () => {
    const fx = await acme();
    const eve = await signInGithubUser(fx.db, profile(3, "eve"));
    await expect(exportOrg(fx.db, fx.bob.id, fx.org.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(exportOrg(fx.db, eve.id, fx.org.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(exportOrg(fx.db, fx.ada.id, "nope")).rejects.toBeInstanceOf(NotFoundError);
  });

  test("reads in bulk: a bigger org takes no more statements than a small one", async () => {
    let count = 0;
    // Every statement during an export is one of its reads.
    const db = testDb(() => {
      count += 1;
    });
    const ada = await signInGithubUser(db, profile(1, "ada"));
    const small = await createOrg(db, ada.id, "Small");
    const big = await createOrg(db, ada.id, "Big");
    const one = await createProject(db, ada.id, small.id, "web");
    await shot(db, await build(db, one.id, 0), "home", { reviewedBy: ada.id });
    const projects = await Promise.all(
      ["a", "b", "c", "d"].map((name) => createProject(db, ada.id, big.id, name)),
    );
    const buildIds = await Promise.all(
      projects.flatMap((p) => [0, 1, 2].map((minute) => build(db, p.id, minute))),
    );
    await Promise.all(
      buildIds.flatMap((id) =>
        ["home", "about", "pricing"].map((s) => shot(db, id, s, { reviewedBy: ada.id })),
      ),
    );
    const statements = async (orgId: string) => {
      count = 0;
      await readExport(db, ada.id, orgId);
      return count;
    };
    const forSmall = await statements(small.id);
    const forBig = await statements(big.id);
    expect(forBig).toBe(forSmall);
    expect(forSmall).toBeLessThanOrEqual(12);
  });
});
