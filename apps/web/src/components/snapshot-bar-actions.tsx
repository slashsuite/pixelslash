import { Button, ButtonGroup, Kbd } from "@slashsuite/ui-react";
import { useHydrated } from "#/components/ui";

/** The review bar's buttons: walk, flag, decide and the key list, each with the key that does the same. */

/** The key that does the same as a button; a phone has no keys, so it gives the room back. */
function KeyHint({ children }: { children: string }) {
  return (
    <span aria-hidden="true" className="hidden sm:inline">
      <Kbd>{children}</Kbd>
    </span>
  );
}

export type BarActions = {
  onPrevious: (() => void) | null;
  onNext: (() => void) | null;
  onAccept: () => void;
  onReject: () => void;
  /** Open or close the flag form; `flagOpen` says which. Flagging is not a review decision. */
  onFlag: () => void;
  flagOpen: boolean;
  onHelp: () => void;
};

/** Previous and next shot, each with the key that does the same. */
export function Walk({ onPrevious, onNext }: Pick<BarActions, "onPrevious" | "onNext">) {
  const hydrated = useHydrated();
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        aria-label="Previous shot"
        aria-keyshortcuts="k"
        disabled={!hydrated || !onPrevious}
        onClick={() => onPrevious?.()}
      >
        ‹ <KeyHint>k</KeyHint>
      </Button>
      <Button
        variant="outline"
        size="sm"
        aria-label="Next shot"
        aria-keyshortcuts="j"
        disabled={!hydrated || !onNext}
        onClick={() => onNext?.()}
      >
        › <KeyHint>j</KeyHint>
      </Button>
    </>
  );
}

/** Flag detection: not a review decision, so on a phone it scrolls away with the title. */
export function FlagButton({ actions }: { actions: BarActions }) {
  const hydrated = useHydrated();
  return (
    <Button
      variant="outline"
      size="sm"
      aria-expanded={actions.flagOpen}
      pressed={actions.flagOpen}
      disabled={!hydrated}
      title="Missed change or false positive: tell PixelSlash the diff got this shot wrong"
      icon="alert"
      onClick={actions.onFlag}
    >
      Flag detection
    </Button>
  );
}

/** Reject and Accept, each with the key that does the same. */
export function Decide({
  actions,
  canDecide,
  why,
}: {
  actions: BarActions;
  canDecide: boolean;
  why: string | undefined;
}) {
  const hydrated = useHydrated();
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        tone="danger"
        aria-keyshortcuts="r"
        disabled={!hydrated || !canDecide}
        title={why}
        icon="close"
        onClick={actions.onReject}
      >
        Reject <KeyHint>r</KeyHint>
      </Button>
      <Button
        size="sm"
        tone="positive"
        aria-keyshortcuts="a"
        disabled={!hydrated || !canDecide}
        title={why}
        icon="check"
        onClick={actions.onAccept}
      >
        Accept <KeyHint>a</KeyHint>
      </Button>
    </>
  );
}

/** The key list's button. */
export function HelpButton({ actions }: { actions: BarActions }) {
  const hydrated = useHydrated();
  return (
    <Button
      variant="ghost"
      size="sm"
      data-testid="keyboard-hint"
      aria-label="Keyboard shortcuts"
      aria-keyshortcuts="?"
      disabled={!hydrated}
      onClick={actions.onHelp}
    >
      ?
    </Button>
  );
}

/** Walk, decide, and the key list: each button shows the key that does the same. */
export function Actions({
  actions,
  canDecide,
  why,
}: {
  actions: BarActions;
  canDecide: boolean;
  why: string | undefined;
}) {
  return (
    <ButtonGroup>
      <Walk onPrevious={actions.onPrevious} onNext={actions.onNext} />
      <FlagButton actions={actions} />
      <Decide actions={actions} canDecide={canDecide} why={why} />
      <HelpButton actions={actions} />
    </ButtonGroup>
  );
}
