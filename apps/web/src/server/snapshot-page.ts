import { notFound } from "@tanstack/react-router";
import { baselineBuildOf } from "#/db/baseline-build";
import { snapshotDiffOptions } from "#/db/builds";
import { changeSetOf, positionInSet } from "#/db/change-set";
import type { Db } from "#/db/db";
import { snapshotFlags } from "#/db/flags";
import { projectFlake } from "#/db/flakes";
import { uploadedIgnoreSource } from "#/db/ignore-boxes";
import { isMarker } from "#/db/markers";
import { getProjectWithOrg } from "#/db/orgs";
import { snapshotIgnoreBoxes, snapshotOverrides } from "#/db/override-export";
import { buildView } from "#/db/review";
import { twinsOfBuild } from "#/db/twins";
import { currentShotId } from "#/db/unchanged-shots";
import type { User } from "#/db/users";
import { walkAround } from "#/lib/review-walk";
import { twinEntryOf } from "#/lib/twins";
import { signFlakeOrNull } from "./flake-images";
import { imageUrls } from "./image-urls";
import { or404 } from "./input";
import { snapshotMetrics } from "./snapshot-metrics";

export type SnapshotPageInput = { projectId: string; buildId: string; snapshotId: string };

/** The shot page's data as the viewer asked it, on `db`: split from the server function so a test can run it. It is its own module so the client bundle, where the compiler drops the handler, never reaches `./env`. */
export async function snapshotPageFor(db: Db, user: User, data: SnapshotPageInput) {
  const { project, org } = await or404(getProjectWithOrg(db, user.id, data.projectId));
  const view = await or404(buildView(db, project.id, data.buildId));
  // An entry's id still opens its shot once the shot has a row of its own.
  const walk = walkAround(view.snapshots, await currentShotId(db, data.snapshotId));
  if (!walk) throw notFound();
  const { shot: snapshot, position, total, previousId, nextId } = walk;
  const twins = await twinsOfBuild(db, view.build.id);
  const changeSet = await changeSetOf(db, project.id, view.build.id);
  const images = await imageUrls(project.orgId, {
    main: snapshot.baselineKey,
    branch: isMarker(snapshot) ? null : snapshot.imageKey,
    diff: snapshot.diffKey,
    mainBaseline: snapshot.mainBaselineKey,
  });
  return {
    org,
    project,
    build: view.build,
    snapshot,
    /** The build behind the left pane's image, so the viewer names it and does not say "Main". */
    baselineBuild: await baselineBuildOf(db, {
      projectId: project.id,
      snapshotId: snapshot.id,
      defaultBranch: project.defaultBranch,
    }),
    /** This shot's twins on the other platforms (PS-295); null when no other platform is in play. */
    twins: twinEntryOf(twins, snapshot.id),
    images,
    metrics: await snapshotMetrics(project.orgId, snapshot.metricsKey),
    /** The options the config asked for (ob 1494); `snapshot.resolvedDiff` holds what was measured. */
    diffOptions: await snapshotDiffOptions(db, snapshot.id),
    /** The review-UI overrides on this shot's test and variant (ob 1495), each with its snippet. */
    overrides: await snapshotOverrides(db, user.id, project.id, snapshot),
    /** The review-UI ignore boxes on this shot's test and variant (ob 1499), and the source of its own. */
    ignoreBoxes: await snapshotIgnoreBoxes(db, user.id, project.id, snapshot),
    uploadedIgnore: await uploadedIgnoreSource(db, snapshot.id),
    /** Every reviewer's detection flag on this shot (ob 1721); the viewer's own is `mine`. */
    flags: await snapshotFlags(db, {
      userId: user.id,
      projectId: project.id,
      snapshotId: snapshot.id,
    }),
    /** The flaky-shot record the shot is labelled with (ob 1724), its evidence's images signed. */
    flake: await signFlakeOrNull(
      project.orgId,
      await projectFlake(db, project.id, snapshot.flakeId),
    ),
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
