import type { Fail } from "./diff-options.ts";

/**
 * One step a route or story takes on its settled page before the shot: click, hover or type into
 * what a selector matches, or advance the paused page clock by a set number of ms. An advance fires
 * the timers due in that time and no others, so a shot after one is as byte-stable as one without.
 */
export type Action =
  | { click: string }
  | { hover: string }
  | { type: string; text: string }
  | { advance: number };

/**
 * The most one `advance`, or the advances of one action list together, may move the clock.
 * `page.clock.runFor` does not watch the shot deadline, so a huge advance with a short timer would
 * run millions of callbacks and hang the shot; this bounds that count.
 */
const MAX_ADVANCE_MS = 60000;

const SHAPES = "{ click }, { hover }, { type, text } or { advance }";

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function selector(v: unknown, where: string, fail: Fail): string {
  if (typeof v !== "string" || v === "") fail(where, "must be a non-empty CSS selector");
  return v;
}

function advance(ms: unknown, where: string, fail: Fail): number {
  if (typeof ms !== "number" || !Number.isInteger(ms) || ms <= 0)
    fail(where, "must be a positive whole number of ms");
  if (ms > MAX_ADVANCE_MS) fail(where, `must be at most ${MAX_ADVANCE_MS} ms`);
  return ms;
}

function action(v: unknown, where: string, fail: Fail): Action {
  if (!isObj(v)) fail(where, `must be ${SHAPES}`);
  const keys = Object.keys(v).toSorted().join(",");
  if (keys === "click") return { click: selector(v.click, `${where}.click`, fail) };
  if (keys === "hover") return { hover: selector(v.hover, `${where}.hover`, fail) };
  if (keys === "text,type") {
    if (typeof v.text !== "string") fail(`${where}.text`, "must be a string");
    return { type: selector(v.type, `${where}.type`, fail), text: v.text };
  }
  if (keys === "advance") return { advance: advance(v.advance, `${where}.advance`, fail) };
  return fail(where, `must be ${SHAPES}`);
}

/** A route's or story's `actions`: undefined when it has none, so a shot without them is taken as before. */
export function parseActions(v: unknown, where: string, fail: Fail): Action[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length === 0) fail(where, "must be a non-empty array of actions");
  const actions = v.map((a, i) => action(a, `${where}[${i}]`, fail));
  const total = actions.reduce((sum, a) => sum + ("advance" in a ? a.advance : 0), 0);
  if (total > MAX_ADVANCE_MS) fail(where, `advances add up to more than ${MAX_ADVANCE_MS} ms`);
  return actions;
}

/**
 * An `advance` moves the paused clock `stabilise.timers` installs; without it there is no clock to
 * move, so the first list (by its config path) that advances is a config error.
 */
export function checkAdvances(
  routes: { actions?: Action[] }[],
  storybook: { actions: Record<string, Action[]> } | undefined,
  timers: boolean,
  fail: Fail,
): void {
  if (timers) return;
  const lists: [string, Action[] | undefined][] = routes.map((r, i) => [
    `routes[${i}].actions`,
    r.actions,
  ]);
  for (const [id, a] of Object.entries(storybook?.actions ?? {}))
    lists.push([`storybook.actions.${id}`, a]);
  const at = lists.find(([, actions]) => actions?.some((a) => "advance" in a));
  if (at) fail(at[0], "advance needs the paused clock: set stabilise.timers (and clock)");
}
