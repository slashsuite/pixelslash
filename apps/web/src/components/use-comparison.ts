import { linkToBuild } from "./snapshot-base-link";
import { useViewState } from "./snapshot-viewer";
import type { IgnoreRect } from "#/db/schema";
import type { getSnapshotPage } from "#/server/fns";
import { formatNumber, formatPercent } from "#/lib/format";
import { ignoreAreas } from "#/lib/ignore-areas";
import { basesOf, shownBase } from "#/lib/viewer-bases";

/**
 * What the shot can be compared with, the comparison on screen, and the areas that one ignored
 * (with the box being placed, `pending`). Worked out once, so the viewer, the hatch, the edge
 * warning and the side panel all speak of the same comparison.
 */
export function useComparison(
  data: Awaited<ReturnType<typeof getSnapshotPage>>,
  pending: IgnoreRect | null,
) {
  const { snapshot, images, project, build, baselineBuild } = data;
  const view = useViewState();
  const bases = basesOf(
    { branch: build.branch, baselineBuild, snapshot, images },
    { number: formatNumber, percent: formatPercent },
    linkToBuild(project.id),
  );
  const shown = shownBase(bases, view.base, snapshot.id);
  const ignored = ignoreAreas(
    { ...snapshot, diffResult: shown.result },
    data.uploadedIgnore,
    pending,
  );
  return { view, bases, shown, ignored };
}
