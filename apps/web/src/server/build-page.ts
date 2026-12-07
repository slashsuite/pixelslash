import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import type { Db } from "#/db/db";
import { isFirstBuild } from "#/db/first-build";
import { projectModelSource } from "#/db/models";
import { orgRetentionDays } from "#/db/org-plans";
import { getProjectWithOrg } from "#/db/orgs";
import { overrideChanges } from "#/db/overrides";
import { buildView } from "#/db/review";
import { flakeRecaptures } from "#/db/run-metrics";
import { twinsOfBuild } from "#/db/twins";
import type { User } from "#/db/users";
import { buildExpiry } from "#/lib/retention";
import { reviewGroupOf } from "#/lib/snapshot-groups";
import { plans, retentionDays } from "./env";
import { imageUrls } from "./image-urls";
import { or404 } from "./input";

export type BuildPageInput = { projectId: string; buildId: string };

/** The build page's data as the viewer asked it, on `db`: its own module for the same reasons as `snapshotPageFor`. */
export async function buildPageFor(db: Db, user: User, data: BuildPageInput) {
  const { project, org } = await or404(getProjectWithOrg(db, user.id, data.projectId));
  const view = await or404(buildView(db, project.id, data.buildId));
  // A card shows the branch shot (cropped to the change in the browser): a changed or new shot has
  // one, a removed one only has the baseline's. No blob is made for it.
  const thumbs: Record<string, string> = {};
  await inOrder(view.snapshots, async (shot) => {
    const group = reviewGroupOf(shot);
    if (group !== "changed" && group !== "new") return true;
    const { branch } = await imageUrls(project.orgId, {
      main: null,
      branch: shot.imageKey,
      diff: null,
    });
    if (branch) thumbs[shot.id] = branch;
    return true;
  });
  const firstBuild = await isFirstBuild(db, view.build);
  /** Review-UI threshold changes to this build's tests, newest first. */
  const names = [...new Set(view.snapshots.map((shot) => shot.name))];
  const thresholdChanges = await overrideChanges(db, user.id, project.id, names);
  const modelConfigured = (await projectModelSource(db, user.id, project.id)).source !== "none";
  const recaptures = await flakeRecaptures(db, view.build.id, view.snapshots);
  // The org's plan window, read here and never sent: an owner does not see a plan name.
  const days = await orgRetentionDays(db, plans(), project.orgId, retentionDays());
  const expiry = buildExpiry(view.build, project.defaultBranch, days, new Date());
  const twins = await twinsOfBuild(db, view.build.id);
  return {
    org,
    project,
    ...view,
    twins,
    expiry,
    thumbs,
    firstBuild,
    thresholdChanges,
    modelConfigured,
    recaptures,
  };
}
