import { Button } from "@slashsuite/ui-react";
import { useState, useEffect, useMemo } from "react";
import { getSnapshotMetrics, type getSnapshotPage } from "#/server/fns";
import { MetricsPanel } from "./metrics-panel";

type ShotPage = Awaited<ReturnType<typeof getSnapshotPage>>;

// Keep the request alive when the panel folds. Each activation has its own
// identity, even when returning to the same shot before a read finishes.
export function useLayoutMetrics({ project, build, snapshot }: ShotPage) {
  const projectId = project.id,
    buildId = build.id,
    snapshotId = snapshot.id;
  const [attempt, retry] = useState(0);
  const request = useMemo(
    () => (snapshot.metricsKey ? { data: { projectId, buildId, snapshotId }, attempt } : null),
    [projectId, buildId, snapshotId, snapshot.metricsKey, attempt],
  );
  const [result, setResult] = useState<{
    request: typeof request;
    metrics: Awaited<ReturnType<typeof getSnapshotMetrics>> | "failed";
  }>();
  useEffect(() => {
    if (!request) return undefined;
    let active = true;
    void getSnapshotMetrics({ data: request.data }).then(
      (metrics) => {
        if (active) setResult({ request, metrics });
      },
      () => {
        if (active) setResult({ request, metrics: "failed" });
      },
    );
    return () => {
      active = false;
    };
  }, [request]);
  if (!request || result?.request !== request) return null;
  if (result.metrics === "failed")
    return (
      <Button type="button" variant="ghost" size="sm" onClick={() => retry((n) => n + 1)}>
        Retry layout metrics
      </Button>
    );
  return <MetricsPanel metrics={result.metrics} />;
}
