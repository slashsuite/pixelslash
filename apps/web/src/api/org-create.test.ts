import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, test } from "vitest";
import { createOrg } from "#/db/orgs";
import { members, orgs } from "#/db/schema";
import { issueOrgToken, issueUserToken } from "#/db/tokens";
import { signInGithubUser } from "#/db/users";
import { d1Db } from "#/test/store";
import type { ApiDeps } from "./handler";
import { call, idOf, memoryStore, setup } from "./test-support";

const post = (deps: ApiDeps, token: string | null, body: unknown) =>
  call(deps, "POST /api/v1/orgs", token, JSON.stringify(body));

test("a personal token creates an org once and can use its id to create a project", async () => {
  const { db, deps, acme } = await setup();
  const userId = acme.user.id;
  const { token } = await issueUserToken(db, userId, "cli", null);
  const name = "x".repeat(100);
  const made = await post(deps, token, { name: " " + name + " " });
  expect(made.status).toBe(201);
  const id = await idOf(made.clone());
  expect(await made.json()).toEqual({ api_version: 1, id, name, created: true });
  const again = await post(deps, token, { name });
  expect(again.status).toBe(200);
  expect(await again.json()).toEqual({ api_version: 1, id, name, created: false });
  expect(await db.select().from(members).where(eq(members.orgId, id))).toMatchObject([
    { userId, role: "owner" },
  ]);
  const project = await call(
    deps,
    "POST /api/v1/projects",
    token,
    JSON.stringify({ name: "web", org: id }),
  );
  expect(project.status).toBe(201);
  expect(await project.json()).toMatchObject({ org: { id, name } });
});

describe("local D1", () => {
  let deps: ApiDeps;

  beforeAll(async () => {
    const { db, dispose } = await d1Db();
    deps = {
      db,
      store: memoryStore().store,
      imageSecret: () => "test",
      defaultDiffLocation: () => "server",
      plans: new Map(),
    };
    return dispose;
  });

  test("concurrent requests by a first-time owner share one org and membership", async () => {
    const { db } = deps;
    const user = await signInGithubUser(db, {
      githubId: 1,
      login: "ada",
      name: null,
      avatarUrl: null,
    });
    const userId = user.id;
    const { token } = await issueUserToken(db, userId, "cli", null);
    const responses = await Promise.all(
      Array.from({ length: 4 }, () => post(deps, token, { name: "Lab" })),
    );
    expect(responses.map((r) => r.status).toSorted((a, b) => a - b)).toEqual([200, 200, 200, 201]);
    const ids = await Promise.all(responses.map(idOf));
    expect(new Set(ids).size).toBe(1);
    expect(await db.select().from(orgs)).toMatchObject([{ id: ids[0], name: "Lab" }]);
    expect(await db.select().from(members)).toMatchObject([
      { orgId: ids[0], userId, role: "owner" },
    ]);
  });
});

test("only exact live memberships match, and a non-owner or ambiguous match conflicts", async () => {
  const { db, deps, acme } = await setup();
  const eve = await signInGithubUser(db, {
    githubId: 2,
    login: "eve",
    name: null,
    avatarUrl: null,
  });
  const { token } = await issueUserToken(db, eve.id, "cli", null);
  const create = (name: string) => post(deps, token, { name });
  const own = await create("Acme");
  expect(own.status).toBe(201);
  const id = await idOf(own);
  expect(id).not.toBe(acme.org.id);
  expect((await create("acme")).status).toBe(201);
  await db.update(orgs).set({ deletedAt: new Date() }).where(eq(orgs.id, id));
  const replacement = await create("Acme");
  expect(replacement.status).toBe(201);
  expect(await idOf(replacement)).not.toBe(id);
  await db.insert(members).values({ orgId: acme.org.id, userId: eve.id });
  const before = await db.select().from(orgs);
  expect((await create("Acme")).status).toBe(409);
  expect(await db.select().from(orgs)).toEqual(before);
  const other = await createOrg(db, acme.user.id, "Team");
  await db.insert(members).values({ orgId: other.id, userId: eve.id });
  const rows = await db.select().from(members);
  const refused = await create("Team");
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ error: { code: "conflict" } });
  expect(await db.select().from(members)).toEqual(rows);
  expect(await db.select().from(orgs)).toEqual([...before, other]);
});

test("auth and body refusals leave orgs and memberships untouched", async () => {
  const { db, deps, acme } = await setup();
  const { token } = await issueUserToken(db, acme.user.id, "cli", null);
  const org = await issueOrgToken(db, acme.user.id, acme.org.id, "ci");
  const before = await db.select().from(orgs);
  const roles = await db.select().from(members);
  const denied = await Promise.all(
    [null, "invalid", acme.token, org.token].map((key) => post(deps, key, { name: "Lab" })),
  );
  expect(denied.map((r) => r.status)).toEqual([401, 401, 403, 403]);
  const invalid = [
    null,
    [],
    {},
    { name: 1 },
    { name: "  " },
    { name: "x".repeat(101) },
    { name: "Lab", role: "owner" },
  ];
  const responses = await Promise.all(invalid.map((body) => post(deps, token, body)));
  expect(responses.map((r) => r.status)).toEqual(invalid.map(() => 400));
  expect(await db.select().from(orgs)).toEqual(before);
  expect(await db.select().from(members)).toEqual(roles);
});

function failingOwnerInsert() {
  let fail = false;
  const beforeQuery = (query: string) => {
    if (fail && query.startsWith('insert into "members"')) throw new Error("owner insert failed");
  };
  return {
    beforeQuery,
    arm: () => {
      fail = true;
    },
  };
}

test("failure inserting the owner rolls back the organization", async () => {
  const failure = failingOwnerInsert();
  const { db, deps, acme } = await setup(failure.beforeQuery);
  const { token } = await issueUserToken(db, acme.user.id, "cli", null);
  const before = await db.select().from(orgs);
  failure.arm();
  await expect(post(deps, token, { name: "Lab" })).rejects.toThrow("owner insert failed");
  expect(await db.select().from(orgs)).toEqual(before);
});
