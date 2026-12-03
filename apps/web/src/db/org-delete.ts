import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { and, asc, eq, inArray, isNotNull, isNull, notExists } from "drizzle-orm";
import { type SweepBlobStore, orgSweepBlobs } from "#/storage/blobs";
import { type Db, ForbiddenError, NotFoundError } from "./db";
import { requireOwner } from "./members";
import { builds, ciTokens, members, orgs, projects } from "./schema";
import { invites } from "./schema-invites";
import { orgTokens } from "./schema-org-tokens";

/**
 * Deleting an org is two steps. The owner's request marks it deleted and, in the same batch, removes
 * every way in: its members, invites and org tokens, and the CI tokens of its projects. From then on
 * every gate reads the org as not found. The hourly sweep (`purgeDeletedOrgs`) then removes its
 * builds and blobs a batch at a time, and last the org row itself, whose remaining rows cascade.
 * Nothing is restored and there is no grace period.
 */

/** The confirmation did not name the org exactly. */
export class ConfirmNameError extends ForbiddenError {
  constructor() {
    super("Type the organization's name exactly to delete it.");
    this.name = "ConfirmNameError";
  }
}

/** An owner deletes `orgId` by typing its name: a non-member reads it as not found, a member is refused. */
export async function deleteOrg(
  db: Db,
  userId: string,
  orgId: string,
  confirmName: string,
): Promise<void> {
  await requireOwner(db, userId, orgId);
  const [org] = await db
    .select({ name: orgs.name })
    .from(orgs)
    .where(and(eq(orgs.id, orgId), isNull(orgs.deletedAt)));
  if (!org) throw new NotFoundError("org");
  if (org.name !== confirmName.trim()) throw new ConfirmNameError();
  const orgProjects = db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.orgId, orgId));
  await db.batch([
    db.update(orgs).set({ deletedAt: new Date() }).where(eq(orgs.id, orgId)),
    db.delete(ciTokens).where(inArray(ciTokens.projectId, orgProjects)),
    db.delete(orgTokens).where(eq(orgTokens.orgId, orgId)),
    db.delete(invites).where(eq(invites.orgId, orgId)),
    db.delete(members).where(eq(members.orgId, orgId)),
  ]);
}

/** What one sweep did to one deleted org (or, in a dry run, would do). */
export type OrgPurge = {
  orgId: string;
  buildsDeleted: number;
  blobsDeleted: number;
  /** The org row is gone, with every row that cascades from it. */
  purged: boolean;
};

export type PurgeOptions = {
  /** At most this many builds, and then this many emptied orgs, in one sweep. */
  limit: number;
  /** List what would go and delete nothing. */
  dryRun: boolean;
};

/** A build of an org that `orgs` names, joined through its project. */
const buildsOfOrg = (db: Db) =>
  db
    .select({ id: builds.id })
    .from(builds)
    .innerJoin(projects, eq(projects.id, builds.projectId))
    .where(eq(projects.orgId, orgs.id));

/**
 * One sweep over deleted orgs. Each build goes blobs first, then its row (its snapshots and
 * unchanged shots cascade), so a sweep stopped part way leaves no blob of a build whose row is
 * gone. An org with no build left has what remains under `orgs/<id>/` deleted, then its row, and
 * only while it still has no build: one an upload in flight made keeps it for the next sweep.
 */
export async function purgeDeletedOrgs(
  db: Db,
  store: SweepBlobStore,
  { limit, dryRun }: PurgeOptions,
): Promise<OrgPurge[]> {
  const tally = new Map<string, OrgPurge>();
  const of = (orgId: string) => {
    const known = tally.get(orgId) ?? { orgId, buildsDeleted: 0, blobsDeleted: 0, purged: false };
    tally.set(orgId, known);
    return known;
  };
  const doomed = await db
    .select({ id: builds.id, orgId: projects.orgId })
    .from(builds)
    .innerJoin(projects, eq(projects.id, builds.projectId))
    .innerJoin(orgs, eq(orgs.id, projects.orgId))
    .where(isNotNull(orgs.deletedAt))
    .orderBy(asc(builds.createdAt), asc(builds.id))
    .limit(limit);
  await inOrder(doomed, async (build) => {
    const blobs = orgSweepBlobs(store, build.orgId);
    const keys = (await blobs.list(`builds/${build.id}`)).map((b) => b.key);
    if (!dryRun) {
      await blobs.deleteMany(keys);
      await db.delete(builds).where(eq(builds.id, build.id));
    }
    const org = of(build.orgId);
    org.buildsDeleted += 1;
    org.blobsDeleted += keys.length;
    return true;
  });
  const empty = await db
    .select({ id: orgs.id })
    .from(orgs)
    .where(and(isNotNull(orgs.deletedAt), notExists(buildsOfOrg(db))))
    .orderBy(asc(orgs.deletedAt))
    .limit(limit);
  await inOrder(empty, async ({ id }) => {
    const keys = (await store.list(`orgs/${id}`)).map((b) => b.key);
    const org = of(id);
    org.blobsDeleted += keys.length;
    if (dryRun) return true;
    await store.deleteMany(keys);
    const gone = await db
      .delete(orgs)
      .where(and(eq(orgs.id, id), isNotNull(orgs.deletedAt), notExists(buildsOfOrg(db))))
      .returning({ id: orgs.id });
    org.purged = gone.length > 0;
    return true;
  });
  return [...tally.values()];
}

/** One log line per org a sweep touched. */
export function purgeSummary(purges: OrgPurge[], dryRun: boolean): string[] {
  return purges.map(({ orgId, buildsDeleted, blobsDeleted, purged }) => {
    const counts = `${buildsDeleted} builds, ${blobsDeleted} blobs`;
    if (dryRun) return `deleted org ${orgId} dry run: would delete ${counts}`;
    return `deleted org ${orgId}: deleted ${counts}${purged ? "; org purged" : ""}`;
  });
}
