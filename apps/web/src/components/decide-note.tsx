import { Callout, Text } from "@slashsuite/ui-react";
import { type DecideBlock, STALLED_TEXT } from "#/lib/decide-block";

/** The id Reject and Accept are described by, and that a blocked a or r key moves focus to. */
export const DECIDE_NOTE_ID = "decide-note";

/** Moves focus to the reason, so a blocked key says why instead of doing nothing. */
export function focusDecideNote(): void {
  document.getElementById(DECIDE_NOTE_ID)?.focus();
}

/**
 * Before hydration: the loading text, swapped by CSS alone for the stalled text after 8 s
 * (`decide-wait` and `decide-stall` in styles.css). A page whose script never runs never
 * re-renders, so only CSS can change what it says. Once React hydrates, the block is no longer
 * "loading" and this goes.
 */
function Loading({ text }: { text: string }) {
  return (
    <span className="decide-swap">
      <span className="decide-wait">{text}</span>
      <span className="decide-stall">{STALLED_TEXT}</span>
    </span>
  );
}

/**
 * Why Reject and Accept do nothing now, as text in the sticky bar (a `title` is never seen on a
 * phone or on a disabled button), and a refused decision, kept in the bar so it stays in view while
 * the page is scrolled to the change. Renders nothing when there is nothing to say. The
 * passing reasons (loading, saving) float below the bar (`decide-float`), so hydration or a save
 * does not change the bar's height and move the shot. A build that takes no decisions and a
 * refusal take a line in the bar, so the height it publishes keeps the pane labels clear of them.
 */
export function DecideNote({ block, error }: { block: DecideBlock | null; error: string | null }) {
  return (
    <div
      id={DECIDE_NOTE_ID}
      tabIndex={-1}
      role="status"
      data-testid="decide-note"
      className={!error && block && block.kind !== "not-reviewable" ? "decide-float" : undefined}
    >
      {error && <Callout tone="danger">{error}</Callout>}
      {!error && block && (
        <Text as="p" tone="muted">
          {block.kind === "loading" ? <Loading text={block.text} /> : block.text}
        </Text>
      )}
    </div>
  );
}
