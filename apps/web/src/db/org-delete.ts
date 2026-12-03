import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { and, asc, eq, inArray, isNotNull, isNull, notExists } from "drizzle-orm";
import { type SweepBlobStore, wholeOrgBlobs } from "#/storage/blobs";
import { type Db, ForbiddenError, NotFoundError } from "./db";
import { requireOwner } from "./members";
import { builds, ciTokens, members, orgs, projects } from "./schema";
import { invites } from "./schema-invites";
import { orgTokens } from "./schema-org-tokens";

/**
 * Deleting an org is two steps. The owner's request marks it deleted and, in the same batch, removes
 * every way in: its members, invites and org tokens, and the CI tokens of its projects. From then on
 * every gate reads the org as not found. The hourly sweep (`purgeDeletedOrgs`) then removes its
 * blobs and builds a capped amount per sweep, shared fairly between deleted orgs, and last the org
 * row itself, whose remaining rows cascade. An org of 20,000 builds is gone within a day.
 * Nothing is restored and there is no grace period. The purge always deletes: the owner asked for
 * it, so it never waits on `PIXELSLASH_RETENTION_DELETE`, which guards only the age-based sweeps.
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

/** What one sweep did to one deleted org. */
export type OrgPurge = {
  orgId: string;
  buildsDeleted: number;
  blobsDeleted: number;
  /** The org row is gone, with every row that cascades from it. */
  purged: boolean;
  /** What stopped this org's purge in this sweep; the other orgs went on. */
  error?: Error;
};

/** How much one sweep may do, shared by every deleted org it reaches. */
export type PurgeCaps = {
  /** Deleted orgs one sweep reaches, oldest deleted first. */
  orgs: number;
  /** Listings of an org's blobs, a page of at most 1000 keys each, each page then deleted in one call. */
  blobPages: number;
  /** Build rows deleted in one sweep; their snapshots and unchanged shots cascade. */
  builds: number;
  /** Build rows in one delete statement. */
  buildChunk: number;
};

/**
 * One hourly sweep's caps. A sweep stays inside one scheduled invocation on Workers Paid (1,000 D1
 * queries, 10,000 subrequests, 30 s of CPU at most), with what the sweeps before it spend to spare.
 * `org-purge-sweeps.test.ts` counts what a sweep spends at these caps; at most:
 *
 * - R2: 300 list calls (`blobPages`) and one delete per listed page, so 600 calls, 300,000 blobs.
 * - D1: 1 read of the deleted orgs, one build delete per full chunk (6,000 / 200 = 30) and per org
 *   whose builds run out (100), and one org delete per org (100): 231 statements.
 *
 * An org of 20,000 builds and 1,000,000 blobs is purged in 4 sweeps at these caps; the promise made
 * to the owner is a day (24 sweeps), which the same test holds it to.
 */
export const PURGE_CAPS: PurgeCaps = { orgs: 100, blobPages: 300, builds: 6000, buildChunk: 200 };

/** A build of an org that `orgs` names, joined through its project. */
const buildsOfOrg = (db: Db) =>
  db
    .select({ id: builds.id })
    .from(builds)
    .innerJoin(projects, eq(projects.id, builds.projectId))
    .where(eq(projects.orgId, orgs.id));

/** A deleted org as one sweep sees it: what is left to do, as far as the sweep knows. */
type Purging = OrgPurge & { blobsLeft: boolean; buildsLeft: boolean };

/** What is left of a sweep's caps. */
type Budget = { pages: number; builds: number };

/** What every turn of one sweep shares. */
type Sweep = { db: Db; store: SweepBlobStore; budget: Budget; buildChunk: number };

/**
 * One sweep over deleted orgs. A deleted org has no member, token or invite left, so no upload can
 * reach it, and it goes by its whole `orgs/<id>/` prefix rather than build by build. The sweep takes
 * turns round the deleted orgs, oldest deleted first; in its turn an org deletes one page of its
 * blobs and one chunk of its builds, and once it has none of either, lists its prefix once more,
 * deletes what an upload in flight left there and then its row (only while it still has no build).
 * Turns go round until the caps are spent, so an org with a few builds is purged in its first turn
 * however big the one deleted before it. An org whose turn throws is reported in its `error` and
 * skipped for the rest of the sweep; the others go on.
 */
export async function purgeDeletedOrgs(
  db: Db,
  store: SweepBlobStore,
  caps: PurgeCaps = PURGE_CAPS,
): Promise<OrgPurge[]> {
  const deleted = await db
    .select({ id: orgs.id })
    .from(orgs)
    .where(isNotNull(orgs.deletedAt))
    .orderBy(asc(orgs.deletedAt), asc(orgs.id))
    .limit(caps.orgs);
  const all: Purging[] = deleted.map(({ id }) => ({
    orgId: id,
    buildsDeleted: 0,
    blobsDeleted: 0,
    purged: false,
    blobsLeft: true,
    buildsLeft: true,
  }));
  const sweep: Sweep = {
    db,
    store,
    budget: { pages: caps.blobPages, builds: caps.builds },
    buildChunk: caps.buildChunk,
  };
  /** One turn each for `active`, then another round for those that did something and are not done. */
  const round = async (active: Purging[]): Promise<void> => {
    const again: Purging[] = [];
    await inOrder(active, async (org) => {
      try {
        if ((await turn(sweep, org)) && !org.purged) again.push(org);
      } catch (error) {
        org.error = error instanceof Error ? error : new Error(String(error));
      }
      return true;
    });
    if (again.length > 0) await round(again);
  };
  await round(all);
  return all
    .filter((o) => o.buildsDeleted > 0 || o.blobsDeleted > 0 || o.purged || o.error !== undefined)
    .map(({ blobsLeft: _b, buildsLeft: _r, ...purge }) => purge);
}

/** One org's turn: a page of blobs, a chunk of builds, and the row once both are gone. Whether it did anything. */
async function turn({ db, store, budget, buildChunk }: Sweep, org: Purging): Promise<boolean> {
  const blobs = wholeOrgBlobs(store, org.orgId);
  /** Delete the first page of the org's blobs; false when the budget has no page left. */
  const deletePage = async () => {
    if (budget.pages <= 0) return false;
    budget.pages -= 1;
    const page = await blobs.listPage();
    await blobs.deleteMany(page.blobs.map((b) => b.key));
    org.blobsDeleted += page.blobs.length;
    org.blobsLeft = page.more;
    return true;
  };
  const pageDone = org.blobsLeft && (await deletePage());
  const chunkDone = org.buildsLeft && budget.builds > 0;
  if (chunkDone) {
    const limit = Math.min(buildChunk, budget.builds);
    const chunk = db
      .select({ id: builds.id })
      .from(builds)
      .innerJoin(projects, eq(projects.id, builds.projectId))
      .where(eq(projects.orgId, org.orgId))
      .limit(limit);
    const gone = await db
      .delete(builds)
      .where(inArray(builds.id, chunk))
      .returning({ id: builds.id });
    budget.builds -= gone.length;
    org.buildsDeleted += gone.length;
    org.buildsLeft = gone.length === limit;
  }
  if (org.blobsLeft || org.buildsLeft) return pageDone || chunkDone;
  // Neither is left as far as this sweep saw: one more listing catches an upload that raced the delete.
  if (!(await deletePage())) return pageDone || chunkDone;
  if (org.blobsLeft) return true;
  const gone = await db
    .delete(orgs)
    .where(and(eq(orgs.id, org.orgId), isNotNull(orgs.deletedAt), notExists(buildsOfOrg(db))))
    .returning({ id: orgs.id });
  org.purged = gone.length > 0;
  // A build an upload in flight made keeps the org for another turn.
  org.buildsLeft = !org.purged;
  return true;
}

/** One log line per org a sweep touched. */
export function purgeSummary(purges: OrgPurge[]): string[] {
  return purges.map(({ orgId, buildsDeleted, blobsDeleted, purged, error }) => {
    const counts = `${buildsDeleted} builds, ${blobsDeleted} blobs`;
    const failed = error === undefined ? "" : `; failed: ${error.message}`;
    return `deleted org ${orgId}: deleted ${counts}${purged ? "; org purged" : ""}${failed}`;
  });
}
