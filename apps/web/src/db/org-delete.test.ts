import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { must } from "#/test/must";
import { testDb } from "#/test/store";
import { actorProject, actorProjects } from "./actor";
import { ForbiddenError, NotFoundError } from "./db";
import { inviteMember } from "./invites";
import { ConfirmNameError, deleteOrg } from "./org-delete";
import { createOrg, createProject, listOrgs, requireMember } from "./orgs";
import { ciTokens, members, orgs } from "./schema";
import { invites } from "./schema-invites";
import { orgTokens } from "./schema-org-tokens";
import { issueCiToken, issueOrgToken } from "./tokens";
import { signInGithubUser } from "./users";

const profile = (githubId: number, login: string) => ({
  githubId,
  login,
  name: null,
  avatarUrl: null,
});

/**
 * Alice owns Acme (one project, a CI token, an org token, an invite to Carol) and Other; Bob is a
 * member of Acme, and Eve belongs to neither.
 */
async function acme() {
  const db = testDb();
  const alice = await signInGithubUser(db, profile(1, "alice"));
  const org = await createOrg(db, alice.id, "Acme");
  const other = await createOrg(db, alice.id, "Other");
  const project = await createProject(db, alice.id, org.id, "web");
  const otherProject = await createProject(db, alice.id, other.id, "web");
  await issueCiToken(db, alice.id, project.id, "ci");
  await issueCiToken(db, alice.id, otherProject.id, "ci");
  await issueOrgToken(db, alice.id, org.id, "monorepo");
  await issueOrgToken(db, alice.id, other.id, "monorepo");
  await inviteMember(db, alice, org.id, "bob");
  const bob = await signInGithubUser(db, profile(2, "bob"));
  await inviteMember(db, alice, org.id, "carol");
  const eve = await signInGithubUser(db, profile(5, "eve"));
  return { db, alice, bob, eve, org, other, project, otherProject };
}

/** The rows of `org` that let anyone in, counted per table. */
async function waysIn(fx: Awaited<ReturnType<typeof acme>>, orgId: string, projectId: string) {
  const { db } = fx;
  return {
    members: (await db.select().from(members).where(eq(members.orgId, orgId))).length,
    invites: (await db.select().from(invites).where(eq(invites.orgId, orgId))).length,
    orgTokens: (await db.select().from(orgTokens).where(eq(orgTokens.orgId, orgId))).length,
    ciTokens: (await db.select().from(ciTokens).where(eq(ciTokens.projectId, projectId))).length,
  };
}

describe("deleting an org", () => {
  test("an owner who types its name marks it deleted and removes every way in, and only its", async () => {
    const fx = await acme();
    const otherBefore = await waysIn(fx, fx.other.id, fx.otherProject.id);
    expect(await waysIn(fx, fx.org.id, fx.project.id)).toEqual({
      members: 2,
      invites: 1,
      orgTokens: 1,
      ciTokens: 1,
    });
    await deleteOrg(fx.db, fx.alice.id, fx.org.id, " Acme ");
    const [row] = await fx.db.select().from(orgs).where(eq(orgs.id, fx.org.id));
    expect(row?.deletedAt).toBeInstanceOf(Date);
    expect(await waysIn(fx, fx.org.id, fx.project.id)).toEqual({
      members: 0,
      invites: 0,
      orgTokens: 0,
      ciTokens: 0,
    });
    expect(await waysIn(fx, fx.other.id, fx.otherProject.id)).toEqual(otherBefore);
  });

  test("a member who is not an owner is refused, and someone outside it finds no org", async () => {
    const fx = await acme();
    await expect(deleteOrg(fx.db, fx.bob.id, fx.org.id, "Acme")).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(deleteOrg(fx.db, fx.eve.id, fx.org.id, "Acme")).rejects.toBeInstanceOf(
      NotFoundError,
    );
    const [row] = await fx.db.select().from(orgs).where(eq(orgs.id, fx.org.id));
    expect(row?.deletedAt).toBeNull();
  });

  test("a name that does not match deletes nothing", async () => {
    const fx = await acme();
    await expect(deleteOrg(fx.db, fx.alice.id, fx.org.id, "acme")).rejects.toBeInstanceOf(
      ConfirmNameError,
    );
    expect((await waysIn(fx, fx.org.id, fx.project.id)).members).toBe(2);
  });

  test("straight after, its former members find it nowhere and cannot delete it again", async () => {
    const fx = await acme();
    await deleteOrg(fx.db, fx.alice.id, fx.org.id, "Acme");
    await expect(requireMember(fx.db, fx.bob.id, fx.org.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(requireMember(fx.db, fx.alice.id, fx.org.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect((await listOrgs(fx.db, fx.alice.id)).map((o) => o.name)).toEqual(["Other"]);
    expect(await listOrgs(fx.db, fx.bob.id)).toEqual([]);
    await expect(deleteOrg(fx.db, fx.alice.id, fx.org.id, "Acme")).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});

type Fixture = Awaited<ReturnType<typeof acme>>;
type Actor = Parameters<typeof actorProjects>[1];

/** Each kind of actor that had a way into Acme: Bob, its org token, its project's CI token. */
const actors: [string, (fx: Fixture) => Actor][] = [
  ["user", (fx) => ({ kind: "user", userId: fx.bob.id })],
  ["org-ci", (fx) => ({ kind: "org-ci", orgId: fx.org.id })],
  ["ci", (fx) => ({ kind: "ci", projectId: fx.project.id })],
];

describe("visible() refuses a deleted org's projects on its own", () => {
  test.each(actors)(
    "a %s actor reaches none of them, even while a members row still names the org",
    async (_kind, actorOf) => {
      const fx = await acme();
      // Only the mark, as if the batch's deletes had not run: the members row stays.
      await fx.db.update(orgs).set({ deletedAt: new Date() }).where(eq(orgs.id, fx.org.id));
      must(
        (await fx.db.select().from(members).where(eq(members.userId, fx.bob.id)))[0],
        "Bob's members row",
      );
      const actor = actorOf(fx);
      await expect(actorProject(fx.db, actor, fx.project.id)).rejects.toBeInstanceOf(NotFoundError);
      expect(await actorProjects(fx.db, actor)).toEqual([]);
      const alice = await actorProjects(fx.db, { kind: "user", userId: fx.alice.id });
      expect(alice.map((p) => p.org.name)).toEqual(["Other"]);
    },
  );
});
