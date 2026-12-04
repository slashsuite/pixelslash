import { describe, expect, test } from "vitest";
import { deleteOrg } from "#/db/org-delete";
import { members } from "#/db/schema";
import { issueOrgToken, issueUserToken } from "#/db/tokens";
import { signInGithubUser } from "#/db/users";
import { exportFileName } from "#/server/org-export";
import { call, setup } from "./test-support";

/** Ada owns Acme and Other; Bob is a member of Acme; each has a personal token. */
async function tokens() {
  const base = await setup();
  const bob = await signInGithubUser(base.db, {
    githubId: 2,
    login: "bob",
    name: null,
    avatarUrl: null,
  });
  await base.db.insert(members).values({ orgId: base.acme.org.id, userId: bob.id, role: "member" });
  const ada = await issueUserToken(base.db, base.acme.user.id, "laptop", null);
  const bobs = await issueUserToken(base.db, bob.id, "laptop", null);
  const org = await issueOrgToken(base.db, base.acme.user.id, base.acme.org.id, "monorepo");
  return { ...base, ada: ada.token, bob: bobs.token, org: org.token };
}

const path = (orgId: string) => `GET /api/v1/orgs/${orgId}/export`;

describe("GET /api/v1/orgs/:id/export", () => {
  test("an owner's personal token downloads the org as JSON", async () => {
    const fx = await tokens();
    const res = await call(fx.deps, path(fx.acme.org.id), fx.ada);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="acme-export.json"');
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toMatchObject({
      version: 1,
      org: { id: fx.acme.org.id, name: "Acme" },
      projects: [{ id: fx.acme.project.id, name: "web" }],
    });
  });

  test("a CI or org token is refused with 403, even the owner's org's", async () => {
    const fx = await tokens();
    const refused = await Promise.all(
      [fx.acme.token, fx.org].map((token) => call(fx.deps, path(fx.acme.org.id), token)),
    );
    expect(refused.map((res) => res.status)).toEqual([403, 403]);
    const bodies = await Promise.all(refused.map((res) => res.json()));
    expect(bodies).toMatchObject([
      { error: { code: "forbidden" } },
      { error: { code: "forbidden" } },
    ]);
  });

  test("a member who is not an owner gets 403", async () => {
    const fx = await tokens();
    const res = await call(fx.deps, path(fx.acme.org.id), fx.bob);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ api_version: 1, error: { code: "forbidden" } });
  });

  test("a stranger, an unknown org and a deleted org are 404; no token is 401", async () => {
    const fx = await tokens();
    expect((await call(fx.deps, path(fx.other.org.id), fx.bob)).status).toBe(404);
    expect((await call(fx.deps, path("nope"), fx.ada)).status).toBe(404);
    expect((await call(fx.deps, path(fx.acme.org.id), null)).status).toBe(401);
    await deleteOrg(fx.db, fx.acme.user.id, fx.acme.org.id, "Acme");
    expect((await call(fx.deps, path(fx.acme.org.id), fx.ada)).status).toBe(404);
  });
});

describe("the download's file name", () => {
  test("is the org's name as a slug, or its id when the name has no letter or digit", () => {
    expect(exportFileName({ id: "o1", name: "Acme & Co." })).toBe("acme-co-export.json");
    expect(exportFileName({ id: "o1", name: "Ünïcode Org" })).toBe("unicode-org-export.json");
    expect(exportFileName({ id: "o-1", name: "!!!" })).toBe("o-1-export.json");
    expect(exportFileName({ id: "o1", name: 'a"b\r\nc' })).toBe("a-b-c-export.json");
  });
});
