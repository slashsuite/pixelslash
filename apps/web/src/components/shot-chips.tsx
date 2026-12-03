import { Icon, MetaList, Pill, Stack } from "@slashsuite/ui-react";
import type { SnapshotView } from "#/db/review";
import { wholePageChange } from "#/lib/thumb-crop";

/**
 * "Most of the page changed", for a shot whose thumbnail is the whole shot because the change spans
 * it. Drawn beside the shot's name, never over the picture, where it would cover the shot's own content.
 * A kind of change, so its own tone and icon: never the grey of a variant, nor a decision's colour.
 */
export function WholePageBadge({ shot }: { shot: Parameters<typeof wholePageChange>[0] }) {
  if (!wholePageChange(shot)) return null;
  return (
    <Pill tone="info" data-testid="shot-thumb-badge">
      <span className="inline-flex items-center gap-1">
        <Icon name="page" size="sm" />
        Most of the page changed
      </span>
    </Pill>
  );
}

/**
 * Under the title: the change when it spans the page (a toned pill), then one quiet run of what
 * describes the shot, the tall-shot cue first and then the variants, as the list rows show them.
 * Nothing to say, no row.
 */
export function ChipsRow({
  shot,
  chips,
  tall,
}: {
  shot: SnapshotView;
  chips: string[];
  tall: boolean;
}) {
  const whole = wholePageChange(shot);
  if (chips.length === 0 && !whole && !tall) return null;
  return (
    <Stack gap="xs" align="start" data-testid="shot-chips">
      <WholePageBadge shot={shot} />
      {(tall || chips.length > 0) && (
        <MetaList>
          {tall && <span data-testid="shot-thumb-tall">Top of a tall shot</span>}
          {chips.map((chip) => (
            <span key={chip}>{chip}</span>
          ))}
        </MetaList>
      )}
    </Stack>
  );
}
