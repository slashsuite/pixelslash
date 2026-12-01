import { useRouter } from "@tanstack/react-router";
import { useState } from "react";
import {
  Button,
  Caption,
  Cluster,
  Divider,
  Overline,
  Pill,
  Stack,
  Text,
} from "@slashsuite/ui-react";
import { useHydrated } from "#/components/ui";
import type { AiSummarySentence } from "#/db/diff-json";
import type { BuildView, SnapshotView } from "#/db/review";
import { formatDateTime } from "#/lib/format";
import { noSummaryReason, tooManyChanges } from "#/lib/summary-limit";
import { isDescribable, summaryCounts } from "#/lib/summary-counts";
import { type ShotLabel, shotLabeller, shownChips } from "#/lib/shot-label";
import { regenerateBuildSummary } from "#/server/model";
import { hrefTo } from "#/lib/href";
import { keyed } from "#/lib/keyed";

const story = (name: string) => name.split("@")[0] ?? name;

/** The sentence's shots are variants of one story: a link names only the variant. */
function oneStory(ids: string[], byId: Map<string, SnapshotView>): boolean {
  return new Set(ids.map((id) => story(byId.get(id)?.name ?? id))).size === 1;
}

/** A link names its theme and its viewport, so one story shot at two widths gives two links that differ. */
function linkText(shot: SnapshotView, label: ShotLabel, variantOnly: boolean): string {
  const variant = shownChips(shot, label).slice(0, 2).join(" · ");
  return variantOnly ? variant : `${label.story} · ${variant}`;
}

type Build = BuildView["build"];

/** Links shown after a sentence before "+N more" (PS-419): a wall of them hides the sentence. */
const LINKS_SHOWN = 8;

/** Sentences shown before "Show all" (PS-419): the summary is a lead, not the page. */
const SENTENCES_SHOWN = 3;

/** One stored sentence, followed by links to the shots it names. */
function Sentence({
  projectId,
  buildId,
  sentence,
  byId,
  label,
  testId,
  lead,
}: {
  projectId: string;
  buildId: string;
  sentence: AiSummarySentence;
  byId: Map<string, SnapshotView>;
  label: (name: string) => ShotLabel;
  testId: string;
  lead?: string;
}) {
  const [all, setAll] = useState(false);
  const named = sentence.shots.filter((id) => byId.has(id));
  const shown = all ? named : named.slice(0, LINKS_SHOWN);
  const hidden = named.length - shown.length;
  return (
    <Text data-testid={testId}>
      {lead && (
        <Text as="span" strong>
          {lead}{" "}
        </Text>
      )}
      {sentence.text}{" "}
      {shown.flatMap((id) => {
        const shot = byId.get(id);
        if (!shot) return [];
        return [
          // The wrapper, because a pill takes no class: a label stays on one line (truncate is
          // nowrap), and a very long one is cut at the column's width rather than widening the page.
          <span key={id} className="inline-block max-w-full truncate align-bottom">
            <Pill
              tone="accent"
              data-testid="summary-shot-link"
              href={hrefTo("/projects/$projectId/builds/$buildId/snapshots/$snapshotId", {
                projectId,
                buildId,
                snapshotId: id,
              })}
            >
              {linkText(shot, label(shot.name), oneStory(named, byId))}
            </Pill>
          </span>,
          " ",
        ];
      })}
      {hidden > 0 && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => setAll(true)}
          data-testid="summary-more-links"
        >
          +{hidden} more
        </Button>
      )}
    </Text>
  );
}

/**
 * The stored sentences, then, for a summary read against the uploader's brief (PS-232), the
 * model's sentence on whether the changes match it: the model's read, never a verdict.
 */
function Sentences({
  projectId,
  build,
  snapshots,
}: {
  projectId: string;
  build: Build;
  snapshots: SnapshotView[];
}) {
  const label = shotLabeller(snapshots.map((shot) => shot.name));
  const byId = new Map(snapshots.map((shot) => [shot.id, shot]));
  const summary = build.aiSummary;
  const shared = { projectId, buildId: build.id, byId, label };
  const [all, setAll] = useState(false);
  const sentences = summary?.sentences ?? [];
  const shown = all ? sentences : sentences.slice(0, SENTENCES_SHOWN);
  return (
    <Stack gap="xs" data-testid="summary-text">
      {keyed(shown, (s) => s.text).map(({ item: sentence, key }) => (
        <Sentence key={key} {...shared} sentence={sentence} testId="summary-sentence" />
      ))}
      {shown.length < sentences.length && (
        <div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setAll(true)}
            data-testid="summary-show-all"
          >
            Show all {sentences.length} sentences
          </Button>
        </div>
      )}
      {summary?.match && (
        <Sentence
          {...shared}
          sentence={summary.match}
          testId="summary-match"
          lead="Against the brief:"
        />
      )}
    </Stack>
  );
}

/** Which model wrote it and when, and the Regenerate action when there is something to ask. */
function Footer({
  projectId,
  build,
  canRegenerate,
}: {
  projectId: string;
  build: Build;
  canRegenerate: boolean;
}) {
  const router = useRouter();
  const hydrated = useHydrated();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const summary = build.aiSummary;
  if (!summary && !canRegenerate) return null;
  const regenerate = () => {
    setBusy(true);
    setError(null);
    void regenerateBuildSummary({ data: { projectId, buildId: build.id } })
      .then(async ({ stored }) => {
        if (!stored) setError("The model made no summary; see the Worker log.");
        await router.invalidate();
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  return (
    <Cluster gap="sm">
      {summary && (
        <Caption as="span" data-testid="summary-model">
          {summary.model} · {formatDateTime(new Date(summary.at))}
          {summary.match && " · read against the brief"}
        </Caption>
      )}
      {canRegenerate && (
        <Button
          variant="outline"
          disabled={!hydrated || busy}
          onClick={regenerate}
          size="sm"
          data-testid="summary-regenerate"
        >
          {busy ? "Regenerating…" : "Regenerate"}
        </Button>
      )}
      {error && (
        <span role="alert">
          <Caption as="span" tone="danger">
            {error}
          </Caption>
        </span>
      )}
    </Cluster>
  );
}

/** The sentences, the reason there are none, or "skip: no judge" when a model made none. */
function SummaryBody({
  projectId,
  build,
  snapshots,
  changed,
  modelConfigured,
  describable,
  pending,
}: {
  projectId: string;
  build: Build;
  snapshots: SnapshotView[];
  changed: number;
  modelConfigured: boolean;
  describable: boolean;
  pending: boolean;
}) {
  // A summary stored before the limit existed is still true of its build, so it stays.
  if (build.aiSummary)
    return <Sentences projectId={projectId} build={build} snapshots={snapshots} />;
  if (!describable) return null;
  if (modelConfigured && tooManyChanges(changed))
    return (
      <Text tone="muted" data-testid="summary-too-many">
        {noSummaryReason(changed)}
      </Text>
    );
  // Written once every shot is explained (ob 1875); a big build gets none.
  if (pending)
    return (
      <Text tone="muted" data-testid="summary-pending">
        explaining…
      </Text>
    );
  return (
    <Text tone="muted" data-testid="summary-skip">
      skip: no judge.
    </Text>
  );
}

const VERDICTS = new Set(["changes", "passed", "failed"]);

/**
 * The build's AI summary (ob 1668), at the top of the build page: the project model's sentences,
 * each linking to the shots it describes, or "skip: no judge" when none was made. Text for the
 * reviewer; it changes no verdict and no review.
 */
export function BuildSummary({
  projectId,
  build,
  snapshots,
  modelConfigured,
  pending,
}: {
  projectId: string;
  build: Build;
  snapshots: SnapshotView[];
  modelConfigured: boolean;
  /** The summary waits on its shots' explanations. */
  pending: boolean;
}) {
  // A build still measuring, or one that stopped, has no verdict to summarise: what it held
  // before is not shown, and the run that finishes it writes the summary again.
  if (!VERDICTS.has(build.status)) return null;
  const describable = isDescribable(snapshots);
  const changed = snapshots.filter((shot) => shot.diffStatus === "changed").length;
  return (
    <Stack as="section" gap="xs" data-testid="build-summary">
      <Divider />
      <Overline as="h2">AI summary</Overline>
      <SummaryBody
        projectId={projectId}
        build={build}
        snapshots={snapshots}
        changed={changed}
        modelConfigured={modelConfigured}
        describable={describable}
        pending={pending}
      />
      <Text tone="muted" data-testid="summary-counts">
        {summaryCounts(snapshots, build.brief)}
      </Text>
      <Footer
        projectId={projectId}
        build={build}
        // While the queue writes it, a Regenerate would summarise notes not all in yet.
        canRegenerate={modelConfigured && describable && !tooManyChanges(changed) && !pending}
      />
    </Stack>
  );
}
