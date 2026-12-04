import type { Page } from "@playwright/test";

/** The smallest text the review app draws: the kit's smallest step, `text-sm`. */
const FLOOR_PX = 14;

/** One element that holds text of its own, as the browser drew it. */
export type Measured = { text: string; px: number; testid: string };

/**
 * Every visible element with a non-blank text node of its own, and the font size the browser
 * computed for it. Visible means `checkVisibility` with opacity and visibility, in a box wider and
 * taller than 1 px, which leaves out `sr-only` text.
 *
 * Not measured: text inside a shadow root (`querySelectorAll` does not cross one), the value and
 * placeholder of an input or textarea (not text nodes), and `::before` / `::after` content.
 */
export function measureText(page: Page): Promise<Measured[]> {
  return page.evaluate(() => {
    // The computed size is the one number this check is for: it is read, not a look asserted.
    const view = document.defaultView;
    const found: { text: string; px: number; testid: string }[] = [];
    for (const el of document.body.querySelectorAll("*")) {
      const own = [...el.childNodes]
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent ?? "")
        .join("")
        .replace(/\s+/g, " ")
        .trim();
      if (!own) continue;
      if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const box = el.getBoundingClientRect();
      if (box.width <= 1 || box.height <= 1) continue;
      const testid = el.closest("[data-testid]")?.getAttribute("data-testid") ?? "";
      found.push({
        text: own.slice(0, 40),
        px: parseFloat(view?.getComputedStyle(el).fontSize ?? "0"),
        testid,
      });
    }
    return found;
  });
}

/** The measured text drawn under the floor. */
export const underFloor = (all: Measured[]) => all.filter((m) => m.px < FLOOR_PX);

/** One line per offender, for a failure message. */
export const describe = (all: Measured[]) =>
  all.map((m) => `"${m.text}" at ${m.px}px${m.testid ? ` in ${m.testid}` : ""}`).join("\n");
