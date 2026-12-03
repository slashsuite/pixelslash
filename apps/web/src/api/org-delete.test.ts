import { describe, expect, test } from "vitest";
import { deleteOrg } from "#/db/org-delete";
import { issueOrgToken, issueUserToken } from "#/db/tokens";
import { call, idOf, newBuild, setup, snapshotForm } from "./test-support";

/** Ada owns Acme and Other; Acme has a CI token, an org token, and Ada a user token. */
async function deleted() {
  const base = await setup();
  const acmeOrg = await issueOrgToken(base.db, base.acme.user.id, base.acme.org.id, "monorepo");
  const ada = await issueUserToken(base.db, base.acme.user.id, "laptop", null);
  // A build the CI token opened before the delete, still taking shots.
  const open = await idOf(
    await call(base.deps, "POST /api/v1/builds", base.acme.token, newBuild()),
  );
  await deleteOrg(base.db, base.acme.user.id, base.acme.org.id, "Acme");
  return { ...base, acmeOrg, ada, open };
}

describe("straight after an org is deleted, the API reads it as gone", () => {
  test("its CI token is refused, for a new build and for one it opened before", async () => {
    const { deps, acme, open } = await deleted();
    expect((await call(deps, "POST /api/v1/builds", acme.token, newBuild())).status).toBe(401);
    const put = await call(
      deps,
      `PUT /api/v1/builds/${open}/snapshots`,
      acme.token,
      snapshotForm(),
    );
    expect(put.status).toBe(401);
  });

  test("its org token is refused", async () => {
    const { deps, acme, acmeOrg } = await deleted();
    expect((await call(deps, "GET /api/v1/me", acmeOrg.token)).status).toBe(401);
    const build = newBuild({ projectId: acme.project.id });
    expect((await call(deps, "POST /api/v1/builds", acmeOrg.token, build)).status).toBe(401);
  });

  test("a former member's user token finds none of its projects, and still reaches the other org", async () => {
    const { deps, acme, other, ada } = await deleted();
    const into = (projectId: string) =>
      call(deps, "POST /api/v1/builds", ada.token, newBuild({ projectId }));
    expect((await into(acme.project.id)).status).toBe(404);
    expect((await into(other.project.id)).status).toBe(201);
  });
});
