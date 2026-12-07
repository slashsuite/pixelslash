import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { sha256Hex } from "#/lib/crypto";
import { readExport } from "#/test/org-export";
import { testDb } from "#/test/store";
import { actorOrgs } from "./actor";
import { NotFoundError } from "./db";
import { requireOwner } from "./members";
import { exportOrg } from "./org-export";
import { deleteOrg } from "./org-delete";
import {
  createOrg,
  createProject,
  getProject,
  getProjectWithOrg,
  listOrgs,
  requireMember,
} from "./orgs";
import { ciTokens, members } from "./schema";
import { invites } from "./schema-invites";
import { orgTokens } from "./schema-org-tokens";
import {
  issueCiToken,
  issueOrgToken,
  listCiTokens,
  listOrgTokens,
  verifyCiToken,
  verifyOrgToken,
} from "./tokens";
import { signInGithubUser } from "./users";

/*
 * A deleted org is gone at every gate, not only in `visible()`. Each test puts back what the delete
 * removed (a members row, a CI token, an org token, an invite), as a row left behind or written by
 * a request racing the delete would be, and shows the gate still refuses while a live org passes.
 */

const profile = (githubId: number, login: string) => ({
  githubId,
  login,
  name: null,
  avatarUrl: null,
});

const CI_TOKEN = "psci_leftover";
const ORG_TOKEN = "psorg_leftover";

/** Alice owns Acme, deleted, and Other, live; Bob was a member of Acme. Acme's ways in are back. */
async function deletedAcme() {
  const db = testDb();
  const alice = await signInGithubUser(db, profile(1, "alice"));
  const bob = await signInGithubUser(db, profile(2, "bob"));
  const acme = await createOrg(db, alice.id, "Acme");
  const other = await createOrg(db, alice.id, "Other");
  const project = await createProject(db, alice.id, acme.id, "web");
  const otherProject = await createProject(db, alice.id, other.id, "web");
  const liveCi = await issueCiToken(db, alice.id, otherProject.id, "ci");
  const liveOrg = await issueOrgToken(db, alice.id, other.id, "monorepo");
  await deleteOrg(db, alice.id, acme.id, "Acme");
  await db.insert(members).values([
    { orgId: acme.id, userId: alice.id, role: "owner" },
    { orgId: acme.id, userId: bob.id, role: "member" },
  ]);
  await db.insert(ciTokens).values({
    id: crypto.randomUUID(),
    projectId: project.id,
    name: "ci",
    tokenHash: await sha256Hex(CI_TOKEN),
    prefix: CI_TOKEN.slice(0, 9),
    createdBy: alice.id,
  });
  await db.insert(orgTokens).values({
    id: crypto.randomUUID(),
    orgId: acme.id,
    name: "monorepo",
    tokenHash: await sha256Hex(ORG_TOKEN),
    prefix: ORG_TOKEN.slice(0, 10),
    createdBy: alice.id,
  });
  return { db, alice, bob, acme, other, project, otherProject, liveCi, liveOrg };
}

/** The error a missing org or project gives, so a deleted one reads the same. */
const notFound = (what: "org" | "project") => new NotFoundError(what);

describe("a deleted org with its members rows and tokens put back", () => {
  test("requireMember and requireOwner read it as not found, and pass for a live org", async () => {
    const fx = await deletedAcme();
    await expect(requireMember(fx.db, fx.bob.id, fx.acme.id)).rejects.toThrow(notFound("org"));
    await expect(requireMember(fx.db, fx.alice.id, fx.acme.id)).rejects.toThrow(notFound("org"));
    await expect(requireOwner(fx.db, fx.alice.id, fx.acme.id)).rejects.toThrow(notFound("org"));
    await expect(requireMember(fx.db, fx.alice.id, fx.other.id)).resolves.toBeUndefined();
    await expect(requireOwner(fx.db, fx.alice.id, fx.other.id)).resolves.toBeUndefined();
  });

  test("exportOrg reads it as not found, for its owner and its member, and exports a live org", async () => {
    const fx = await deletedAcme();
    await expect(exportOrg(fx.db, fx.alice.id, fx.acme.id)).rejects.toThrow(notFound("org"));
    await expect(exportOrg(fx.db, fx.bob.id, fx.acme.id)).rejects.toThrow(notFound("org"));
    const live = await readExport(fx.db, fx.alice.id, fx.other.id);
    expect(live.org).toEqual({ id: fx.other.id, name: "Other" });
    expect(live.projects.map((p) => p.id)).toEqual([fx.otherProject.id]);
  });

  test("listOrgs and actorOrgs leave it out, for a user and for its org token", async () => {
    const fx = await deletedAcme();
    expect((await listOrgs(fx.db, fx.alice.id)).map((o) => o.name)).toEqual(["Other"]);
    expect(await listOrgs(fx.db, fx.bob.id)).toEqual([]);
    const mine = await actorOrgs(fx.db, { kind: "user", userId: fx.alice.id });
    expect(mine.map((o) => o.name)).toEqual(["Other"]);
    expect(await actorOrgs(fx.db, { kind: "org-ci", orgId: fx.acme.id })).toEqual([]);
    expect(await actorOrgs(fx.db, { kind: "org-ci", orgId: fx.other.id })).toEqual([
      { id: fx.other.id, name: "Other" },
    ]);
  });

  test("getProject and getProjectWithOrg read its project as not found", async () => {
    const fx = await deletedAcme();
    await expect(getProject(fx.db, fx.alice.id, fx.project.id)).rejects.toThrow(
      notFound("project"),
    );
    await expect(getProjectWithOrg(fx.db, fx.alice.id, fx.project.id)).rejects.toThrow(
      notFound("project"),
    );
    expect((await getProject(fx.db, fx.alice.id, fx.otherProject.id)).id).toBe(fx.otherProject.id);
    const live = await getProjectWithOrg(fx.db, fx.alice.id, fx.otherProject.id);
    expect(live.org.name).toBe("Other");
  });

  test("its CI token and its org token verify to null; a live org's still verify", async () => {
    const fx = await deletedAcme();
    expect(await verifyCiToken(fx.db, CI_TOKEN)).toBeNull();
    expect(await verifyOrgToken(fx.db, ORG_TOKEN)).toBeNull();
    expect(await verifyCiToken(fx.db, fx.liveCi.token)).toEqual({
      projectId: fx.otherProject.id,
      orgId: fx.other.id,
    });
    expect(await verifyOrgToken(fx.db, fx.liveOrg.token)).toEqual({ orgId: fx.other.id });
  });

  test("its tokens are listed nowhere", async () => {
    const fx = await deletedAcme();
    const listed = await listOrgTokens(fx.db, fx.alice.id);
    expect(listed.map((t) => t.orgId)).toEqual([fx.other.id]);
    await expect(listCiTokens(fx.db, fx.alice.id, fx.project.id)).rejects.toThrow(
      notFound("project"),
    );
    expect(await listCiTokens(fx.db, fx.alice.id, fx.otherProject.id)).toHaveLength(1);
  });

  test("signing in drops an invite to it without making a member, and accepts a live org's", async () => {
    const fx = await deletedAcme();
    await fx.db.insert(invites).values([
      { id: crypto.randomUUID(), orgId: fx.acme.id, githubLogin: "carol", invitedBy: fx.alice.id },
      { id: crypto.randomUUID(), orgId: fx.other.id, githubLogin: "carol", invitedBy: fx.alice.id },
    ]);
    const carol = await signInGithubUser(fx.db, profile(3, "carol"));
    const joined = await fx.db.select().from(members).where(eq(members.userId, carol.id));
    expect(joined.map((m) => m.orgId)).toEqual([fx.other.id]);
    expect(await fx.db.select().from(invites).where(eq(invites.githubLogin, "carol"))).toEqual([]);
  });
});
