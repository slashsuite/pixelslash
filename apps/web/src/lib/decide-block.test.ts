import { describe, expect, it } from "vitest";
import { LOADING_TEXT, decideBlock } from "#/lib/decide-block";

const base = { hydrated: true, reviewable: true, busy: false, status: "changes" as const };

describe("decideBlock", () => {
  it.each([
    ["nothing blocks", base, null],
    ["not hydrated", { ...base, hydrated: false }, { kind: "loading", text: LOADING_TEXT }],
    [
      "not hydrated wins over a build that takes no decisions",
      { ...base, hydrated: false, reviewable: false },
      { kind: "loading", text: LOADING_TEXT },
    ],
    [
      "an errored build",
      { ...base, reviewable: false, status: "errored" as const },
      { kind: "not-reviewable", text: "This build is errored; a new build is needed." },
    ],
    [
      "a decision in flight",
      { ...base, busy: true },
      { kind: "busy", text: "Saving the decision." },
    ],
  ])("%s", (_name, input, expected) => {
    expect(decideBlock(input)).toEqual(expected);
  });
});
