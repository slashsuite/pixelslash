import { Icon, type IconName } from "@slashsuite/ui-react";
import type { ReactNode } from "react";

/** An icon and its text as a pill's content: the kit's `Pill` takes no icon of its own. */
export function IconText({ name, children }: { name: IconName; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1">
      <Icon name={name} size="sm" />
      {children}
    </span>
  );
}
