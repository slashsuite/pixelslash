import { visibleMetrics } from "#/db/review-reads";
import { readThree, readPair } from "#/db/read-group";
import { isNotFound, isRedirect, notFound } from "@tanstack/react-router";
import { baselineBuildOf } from "#/db/baseline-build";
import { changeSetOf, positionInSet } from "#/db/change-set";
import type { Db } from "#/db/db";
import { snapshotFlags } from "#/db/flags";
import { projectFlake } from "#/db/flakes";
import { uploadedIgnoreSource } from "#/db/ignore-boxes";
import { isMarker } from "#/db/markers";
import { getProjectWithOrg } from "#/db/orgs";
import { snapshotIgnoreBoxes, snapshotOverrides } from "#/db/override-export";
import { buildView } from "#/db/review";
import { twinsForShot } from "#/db/twins";
import { currentShotId } from "#/db/unchanged-shots";
import type { User } from "#/db/users";
import { info } from "#/lib/log";
import { type PartTimer, timeIf } from "./server-timing";
import { walkAround } from "#/lib/review-walk";
import { signFlakeOrNull } from "./flake-images";
import { imageUrls } from "./image-urls";
import { or404 } from "./input";
import { snapshotMetrics } from "./snapshot-metrics";

export type SnapshotPageInput = { projectId: string; buildId: string; snapshotId: string };

// Worker clocks advance at I/O, so CPU-only work can read zero. Each stage measures
// its own elapsed time. totalMs counts overlapping waits once.
export async function loadSnapshotPage(
  db: Db,
  requireViewer: () => Promise<User>,
  data: SnapshotPageInput,
  now = () => performance.now(),
) {
  const started = now();
  const stagesMs: Record<string, number> = {};
  const counts: Record<string, number> = {};
  const timer: PartTimer = {
    intervals: {
      now,
      record(part, ms) {
        stagesMs[part] = ms;
      },
    },
    count(name, n) {
      counts[name] = (counts[name] ?? 0) + n;
    },
    async time(part, fn) {
      const start = now();
      try {
        return await fn();
      } finally {
        stagesMs[part] = now() - start;
      }
    },
  };
  let status: "ok" | "auth_rejected" | "not_found" | "error" = "error";
  let authenticated = false;
  try {
    const user = await timer.time("auth", requireViewer);
    authenticated = true;
    const page = await snapshotPageFor(db, user, data, timer);
    status = "ok";
    return page;
  } catch (error) {
    if (!authenticated && isRedirect(error)) status = "auth_rejected";
    else if (isNotFound(error)) status = "not_found";
    throw error;
  } finally {
    info(
      JSON.stringify({
        event: "snapshot_page_timing",
        status,
        totalMs: now() - started,
        stagesMs,
        counts,
      }),
    );
  }
}

async function comparisonFor(db: Db, user: User, data: SnapshotPageInput, timer?: PartTimer) {
  const { project, org } = await timeIf(timer, "project", () =>
    or404(getProjectWithOrg(db, user.id, data.projectId)),
  );
  const view = await timeIf(timer, "buildView", () =>
    or404(buildView(db, project.id, data.buildId, { defaultBranch: project.defaultBranch }, timer)),
  );
  // An entry's id still opens its shot once the shot has a row of its own.
  const walk = walkAround(
    view.snapshots,
    await timeIf(timer, "currentShotId", () => currentShotId(db, data.snapshotId)),
  );
  if (!walk) throw notFound();
  return { project, org, view, walk };
}

/** The shot page's data as the viewer asked it, on `db`: split from the server function so a test can run it. It is its own module so the client bundle, where the compiler drops the handler, never reaches `./env`. */
export async function snapshotPageFor(
  db: Db,
  user: User,
  data: SnapshotPageInput,
  timer?: PartTimer,
) {
  const { project, org, view, walk } = await comparisonFor(db, user, data, timer);
  const { shot: snapshot, position, total, previousId, nextId } = walk;
  async function loadFlake() {
    const flake = await timeIf(timer, "projectFlake", () =>
      projectFlake(db, project.id, snapshot.flakeId),
    );
    return timeIf(timer, "signFlakeOrNull", async () => signFlakeOrNull(project.orgId, flake));
  }
  const [twins, changeSet, images] = await readThree(
    timeIf(timer, "twins", () => twinsForShot(db, project, view, snapshot)),
    timeIf(timer, "changeSet", () => changeSetOf(db, project.id, view.build.id)),
    timeIf(timer, "imageUrls", () =>
      imageUrls(project.orgId, {
        main: snapshot.baselineKey,
        branch: isMarker(snapshot) ? null : snapshot.imageKey,
        diff: snapshot.diffKey,
        mainBaseline: snapshot.mainBaselineKey,
      }),
    ),
  );
  const [baselineBuild, diffOptions] = await readPair(
    timeIf(timer, "baseline", () =>
      baselineBuildOf(db, {
        projectId: project.id,
        snapshotId: snapshot.id,
        defaultBranch: project.defaultBranch,
      }),
    ),
    timeIf(timer, "options", async () => snapshot.diffOptions),
  );
  const [overrides, ignoreBoxes, uploadedIgnore] = await readThree(
    timeIf(timer, "overrides", () => snapshotOverrides(db, user.id, project.id, snapshot)),
    timeIf(timer, "snapshotIgnoreBoxes", () =>
      snapshotIgnoreBoxes(db, user.id, project.id, snapshot),
    ),
    timeIf(timer, "uploadedIgnoreSource", () => uploadedIgnoreSource(db, snapshot.id)),
  );
  const [flags, flake] = await readPair(
    timeIf(timer, "flags", () =>
      snapshotFlags(db, {
        userId: user.id,
        projectId: project.id,
        snapshotId: snapshot.id,
      }),
    ),
    loadFlake(),
  );
  return {
    org,
    project,
    build: view.build,
    snapshot,
    /** The build behind the left pane's image, so the viewer names it and does not say "Main". */
    baselineBuild,
    /** This shot's twins on the other platforms (PS-295); null when no other platform is in play. */
    twins,
    images,
    /** The options the config asked for (ob 1494); `snapshot.resolvedDiff` holds what was measured. */
    diffOptions,
    /** The review-UI overrides on this shot's test and variant (ob 1495), each with its snippet. */
    overrides,
    /** The review-UI ignore boxes on this shot's test and variant (ob 1499), and the source of its own. */
    ignoreBoxes,
    uploadedIgnore,
    /** Every reviewer's detection flag on this shot (ob 1721); the viewer's own is `mine`. */
    flags,
    /** The flaky-shot record the shot is labelled with (ob 1724), its evidence's images signed. */
    flake,
    /** The j/k order is the build's order, so a walk visits every shot once. */
    position,
    total,
    previousId,
    nextId,
    /** Every name in the build, so the label reads the same as on the build page. */
    names: view.snapshots.map((shot) => shot.name),
    /**
     * Where this shot sits among the ones a reviewer decides on (`holdsChange`): the changed
     * shots and the unchanged ones that carry an open change. Null off that set. When the build
     * is one of a commit's subprojects (or their parent), it counts the commit's whole change
     * set, since an accept walks on through it.
     */
    review: positionInSet(changeSet, view.snapshots, snapshot.id),
  };
}

export async function loadSnapshotMetrics(
  db: Db,
  requireViewer: () => Promise<User>,
  data: SnapshotPageInput,
) {
  try {
    const user = await requireViewer();
    const row = await visibleMetrics(db, user.id, data);
    if (!row?.key) return null;
    const metrics = await snapshotMetrics(row.orgId, row.key);
    if (!metrics) return null;
    // Membership or the session may have expired while storage was pending.
    await requireViewer();
    const current = await visibleMetrics(db, user.id, data);
    return current?.orgId === row.orgId && current.key === row.key ? metrics : null;
  } catch (error) {
    if (isRedirect(error)) return null;
    throw error;
  }
}
