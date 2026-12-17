import { type PartTimer, timeIf } from "#/server/server-timing";
import { and, eq, inArray, ne } from "drizzle-orm";
import { inBatch, inChunks } from "./chunks";
import type { Db } from "./db";
import { builds, projects, snapshots, users } from "./schema";
import { effectiveDefaultBranch, parentJoin, parentProjects } from "./effective";
import { maskedMatch, matchColumns } from "./masked-match";
import { buildShots } from "./schema-unchanged-shots";

/**
 * Where an unchanged shot's difference from the default branch was decided (ob 1722). Since 1712 a
 * branch build is compared with the branch's previous shot, so a change accepted there reads "no
 * change" here although the shot still differs from the default branch. This names the shot that
 * was accepted, on which build, by whom: read from the stored baseline chain, never re-diffed.
 */
export type ApprovedEarlier = {
  snapshotId: string;
  buildId: string;
  commitSha: string;
  /** The reviewer's GitHub login; null when the account is gone. */
  reviewedBy: string | null;
  reviewedAt: Date | null;
  /** The project's default branch: what the accepted change was measured against. */
  defaultBranch: string;
  /**
   * The default branch's image for this key is not the one the approval was measured against:
   * this shot's main baseline and the approving shot's both exist and their image hashes differ
   * (a re-capture of the same pixels does not count). False when either is unknown, since the
   * page never claims a change it did not measure.
   */
  mainChangedSince: boolean;
};

type Build = Pick<typeof builds.$inferSelect, "id" | "projectId" | "branch">;

/** How many builds back the chain is followed; a branch longer than this reads as plain "no change". */
const MAX_HOPS = 50;

/** Baseline shot id → the shots of this build whose approval waits on it. */
type Waiting = Map<string, string[]>;

const wait = (waiting: Waiting, baselineId: string, ids: string[]) =>
  waiting.set(baselineId, [...(waiting.get(baselineId) ?? []), ...ids]);

/**
 * The baseline shots of one hop, on the same branch and not this build: another branch ends the walk.
 * The ids are sent in parts: beside them the statement binds the project, the branch and the build.
 */
function readLinks(db: Db, build: Build, ids: string[], onChunk?: (startsBatch: boolean) => void) {
  return inBatch(db, ids, 3, (part, startsBatch) => {
    onChunk?.(startsBatch);
    return db
      .select({
        id: snapshots.id,
        buildId: snapshots.buildId,
        ...matchColumns(snapshots),
        reviewState: snapshots.reviewState,
        reviewedAt: snapshots.reviewedAt,
        reviewedBy: users.login,
        baselineSnapshotId: snapshots.baselineSnapshotId,
        mainBaselineKey: snapshots.mainBaselineKey,
        commitSha: builds.commitSha,
      })
      .from(snapshots)
      .innerJoin(builds, eq(builds.id, snapshots.buildId))
      .leftJoin(users, eq(users.id, snapshots.reviewedBy))
      .where(
        and(
          inArray(snapshots.id, part),
          eq(builds.projectId, build.projectId),
          eq(builds.branch, build.branch),
          ne(builds.id, build.id),
        ),
      );
  });
}

type Link = Awaited<ReturnType<typeof readLinks>>[number];

/** The shot that measured the change against the default branch, and someone accepted it. */
const approves = (link: Link) =>
  (link.diffStatus === "changed" || link.diffStatus === "new") && link.reviewState === "accepted";

export async function defaultBranchOf(
  db: Db,
  projectId: string,
  timer?: PartTimer,
): Promise<string | undefined> {
  timer?.count?.("approvalQueries", 1);
  timer?.count?.("approvalCalls", 1);
  const [project] = await db
    .select({ defaultBranch: effectiveDefaultBranch() })
    .from(projects)
    .leftJoin(parentProjects, parentJoin)
    .where(eq(projects.id, projectId));
  return project?.defaultBranch;
}

/** The build that wrote an image, from its key `builds/<buildId>/…`; null for any other shape. */
const ownerOf = (imageKey: string) => /^builds\/([^/]+)\//.exec(imageKey)?.[1] ?? null;

/** The hash an image key stored by content names (`images/<sha256>.png`); null for any other shape. */
const hashOfKey = (imageKey: string) => /^images\/([0-9a-f]{64})\.png$/.exec(imageKey)?.[1] ?? null;

/**
 * The image hash behind each stored image key. An old key is per upload, so main re-captured with
 * the same pixels has a new key: only a differing hash means main changed. A key stored by content
 * names its hash and needs no read. The read goes by the
 * writing build (indexed), so it never scans the table. A key with no known owner or hash (a row
 * older than the hash column) is left out, and its shot reads as not changed.
 */
export async function pixelsOf(
  db: Db,
  keys: string[],
  timer?: PartTimer,
): Promise<Map<string, string>> {
  const wanted = new Set(keys);
  const owners = [...new Set(keys.flatMap((key) => ownerOf(key) ?? []))];
  if (timer?.count) {
    timer.count("approvalPixelsKeys", wanted.size);
    timer.count("approvalPixelsOwners", owners.length);
    timer.count("approvalPixelsChunks", 0);
  }
  // Each statement binds the owning builds and nothing else.
  const rows = await inChunks(owners, 0, (part) => {
    timer?.count?.("approvalQueries", 1);
    timer?.count?.("approvalCalls", 1);
    timer?.count?.("approvalPixelsChunks", 1);
    return db
      .select({ imageKey: snapshots.imageKey, imageSha256: snapshots.imageSha256 })
      .from(snapshots)
      .where(inArray(snapshots.buildId, part));
  });
  timer?.count?.("approvalPixelsRows", rows.length);
  const out = new Map<string, string>();
  for (const key of wanted) {
    const hash = hashOfKey(key);
    if (hash) out.set(key, hash);
  }
  for (const row of rows)
    if (row.imageSha256 && wanted.has(row.imageKey)) out.set(row.imageKey, row.imageSha256);
  return out;
}

/**
 * The unchanged shots of this build, waiting on the shot each was compared against, and the
 * default branch image each was measured against (null when it was not). Read through the view, so
 * a row-less shot waits on its base, the build its pixels came from; the links after it are rows.
 * A masked match (`maskedMatch`) may not be the pixels its baseline was approved with: it waits on nothing.
 */
async function firstHop(db: Db, buildId: string, timer?: PartTimer) {
  timer?.count?.("approvalQueries", 1);
  timer?.count?.("approvalCalls", 1);
  const rows = await db
    .select({
      id: buildShots.id,
      ...matchColumns(buildShots),
      baselineSnapshotId: buildShots.baselineSnapshotId,
      mainBaselineKey: buildShots.mainBaselineKey,
    })
    .from(buildShots)
    .where(and(eq(buildShots.buildId, buildId), eq(buildShots.diffStatus, "unchanged")));
  timer?.count?.("approvalFirstHopRows", rows.length);
  const waiting: Waiting = new Map();
  const mainKeys = new Map<string, string | null>();
  for (const row of rows) {
    mainKeys.set(row.id, row.mainBaselineKey);
    if (row.baselineSnapshotId && !maskedMatch(row))
      wait(waiting, row.baselineSnapshotId, [row.id]);
  }
  return { waiting, mainKeys };
}

/** What ends a walk back through a branch's baselines, and what lets it go on. */
type ChainRule = {
  /** The link decides the shots waiting on it. */
  settles: (link: Link) => boolean;
  /** The link is the same pixels as its own baseline, so the shots wait on that one instead. */
  passes: (link: Link) => boolean;
  /** Told which shots a settling link decided. */
  settle: (link: Link, ids: string[]) => void;
};

/**
 * Walks each waiting shot back through the same branch's earlier shots, up to `MAX_HOPS` builds:
 * a link that `settles` ends the walk for the shots on it (the rule's `settle` is told), one that `passes`
 * hands them to its own baseline, any other ends it with nothing.
 */
async function walkChain(
  db: Db,
  build: Build,
  start: Waiting,
  rule: ChainRule & { timer?: PartTimer | undefined },
) {
  const { timer } = rule;
  let restMs: number | undefined;
  const readHop = async (ids: string[], n: number) => {
    if (!timer) return readLinks(db, build, ids);
    const name = `approvalHop${n < 5 ? n : "Rest"}`;
    timer.count?.(`${name}Ids`, ids.length);
    const read = () =>
      readLinks(db, build, ids, (startsBatch) => {
        if (startsBatch) timer.count?.("approvalCalls", 1);
        timer.count?.("approvalQueries", 1);
        timer.count?.(`${name}Chunks`, 1);
      });
    let links: Link[];
    if (n < 5) {
      links = await timer.time(`buildView.${name}`, read);
    } else if (timer.intervals) {
      const began = timer.intervals.now();
      try {
        links = await read();
      } finally {
        restMs = (restMs ?? 0) + (timer.intervals.now() - began);
      }
    } else {
      // A timer without interval support can count late reads but cannot sum their durations.
      links = await read();
    }
    timer.count?.(`${name}Rows`, links.length);
    return links;
  };
  /** Hop `n` of the walk: read the links the shots wait on, settle or pass them on, then hop again. */
  const hop = async (waiting: Waiting, n: number): Promise<void> => {
    if (n >= MAX_HOPS || waiting.size === 0) return;
    const next: Waiting = new Map();
    timer?.count?.("approvalHops", 1);
    const links = await readHop([...waiting.keys()], n);
    for (const link of links) {
      const ids = waiting.get(link.id) ?? [];
      if (rule.settles(link)) rule.settle(link, ids);
      else if (rule.passes(link) && link.baselineSnapshotId)
        wait(next, link.baselineSnapshotId, ids);
    }
    await hop(next, n + 1);
  };
  try {
    await hop(start, 0);
  } finally {
    if (restMs !== undefined) timer?.intervals?.record("buildView.approvalHopRest", restMs);
  }
}

/** An unchanged shot and the baseline shot it matched. */
export type Open = { id: string; baselineSnapshotId: string };

/**
 * The shots whose difference from main someone already accepted. The walk goes back through the
 * branch's earlier shots that were themselves unchanged against theirs (the same pixels, so one
 * decision covers them all) and stops at the first that is accepted. A rejected or changed shot, a
 * masked match (`maskedMatch`) or a shot on another branch ends it undecided. Accepting a carried change accepts its root, which is
 * unchanged against its own baseline, so this reads `reviewState` and not `diffStatus` (the
 * `approvedEarlier` label wants a change).
 */
export async function decidedOf(db: Db, build: Build, open: Open[]): Promise<Set<string>> {
  const decided = new Set<string>();
  const waiting: Waiting = new Map();
  for (const shot of open) wait(waiting, shot.baselineSnapshotId, [shot.id]);
  await walkChain(db, build, waiting, {
    settles: (link) => link.reviewState === "accepted",
    passes: (link) =>
      link.reviewState === "pending" && link.diffStatus === "unchanged" && !maskedMatch(link),
    settle: (_link, ids) => {
      for (const id of ids) decided.add(id);
    },
  });
  return decided;
}

/**
 * The approval behind each unchanged shot of a branch build. A shot's baseline is walked back through
 * the same branch's earlier shots that were themselves unchanged, to the first that held a change
 * (changed or new) and was accepted. Anything else ends the walk with no label: a baseline on
 * another branch, a pending or rejected change, a row diffed before the baseline was recorded.
 * Nothing at all on the default branch, whose shots are the baseline.
 */
export async function approvedEarlier(
  db: Db,
  build: Build,
  knownDefaultBranch?: string,
  timer?: PartTimer,
): Promise<Map<string, ApprovedEarlier>> {
  const found = new Map<string, ApprovedEarlier>();

  const defaultBranch =
    knownDefaultBranch ??
    (await timeIf(timer, "buildView.approvalDefaultBranch", () =>
      defaultBranchOf(db, build.projectId, timer),
    ));
  if (defaultBranch === undefined || build.branch === defaultBranch) return found;
  const { waiting, mainKeys } = await timeIf(timer, "buildView.approvalFirstHop", () =>
    firstHop(db, build.id, timer),
  );
  const settled: Array<{ id: string; link: Link }> = [];
  const settle = (link: Link, ids: string[]) => {
    for (const id of ids) settled.push({ id, link });
  };
  const rule: ChainRule = {
    settles: approves,
    passes: (link) => link.diffStatus === "unchanged" && !maskedMatch(link),
    settle,
  };
  await walkChain(db, build, waiting, { ...rule, timer });
  // Shots whose main image key differs from the approving shot's: their pixels are compared.
  const mainKeysOf = ({ id, link }: (typeof settled)[number]) => ({
    current: mainKeys.get(id) ?? null,
    approved: link.mainBaselineKey,
  });
  const keys = settled.flatMap((entry) => {
    const { current, approved } = mainKeysOf(entry);
    return current && approved && current !== approved ? [current, approved] : [];
  });
  const pixels =
    keys.length > 0
      ? await timeIf(timer, "buildView.approvalPixels", () => pixelsOf(db, keys, timer))
      : new Map<string, string>();
  for (const entry of settled) {
    const { id: snapshotId, buildId, commitSha, reviewedBy, reviewedAt } = entry.link;
    const { current, approved } = mainKeysOf(entry);
    const was = pixels.get(approved ?? "");
    const is = pixels.get(current ?? "");
    const mainChangedSince = was !== undefined && is !== undefined && was !== is;
    found.set(entry.id, {
      snapshotId,
      buildId,
      commitSha,
      reviewedBy,
      reviewedAt,
      defaultBranch,
      mainChangedSince,
    });
  }
  return found;
}
