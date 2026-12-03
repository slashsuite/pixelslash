import { describe, expect, test } from "vitest";
import { planLimits, planStateOf, plansOf } from "./plans";

/* Made-up plan names and numbers: the real ones are a deployment secret, never in the repo. */

describe("plansOf", () => {
  test("reads each plan's limits, a limit left out being unlimited", () => {
    const parsed = plansOf(
      JSON.stringify({
        "fixture-small": {
          changedShotsPerMonth: 10,
          shotsPerBuild: 5,
          buildsPerDay: 2,
          retentionDays: 7,
        },
        "fixture-open": {},
      }),
    );
    expect(parsed.problem).toBeNull();
    expect(parsed.plans.get("fixture-small")).toEqual({
      changedShotsPerMonth: 10,
      shotsPerBuild: 5,
      buildsPerDay: 2,
      retentionDays: 7,
    });
    expect(parsed.plans.get("fixture-open")).toEqual({});
  });

  test.each([undefined, "", "  "])("unset (%j) is no plans and no problem", (raw) => {
    expect(plansOf(raw)).toEqual({ plans: new Map(), problem: null });
  });

  test.each([
    ["not JSON", "{fixture-small"],
    ["not an object", "[1, 2]"],
    ["a plan that is not an object", '{"fixture-small": 3}'],
    ["a negative limit", '{"fixture-small": {"shotsPerBuild": -1}}'],
    ["a fractional limit", '{"fixture-small": {"shotsPerBuild": 1.5}}'],
    ["a string limit", '{"fixture-small": {"shotsPerBuild": "5"}}'],
    ["an unknown limit", '{"fixture-small": {"seats": 5}}'],
  ])("%s is no plans, named, never a throw", (_, raw) => {
    const parsed = plansOf(raw);
    expect(parsed.plans.size).toBe(0);
    expect(parsed.problem).toMatch(/PIXELSLASH_PLANS/);
  });

  test("one bad plan sets every plan aside, so a typo never half-applies", () => {
    const parsed = plansOf(
      '{"fixture-small": {"shotsPerBuild": 5}, "fixture-big": {"shotsPerBuild": -5}}',
    );
    expect(parsed.plans.size).toBe(0);
  });
});

describe("an org's limits", () => {
  const { plans } = plansOf('{"fixture-small": {"shotsPerBuild": 5}}');

  test("a known plan gives its limits", () => {
    expect(planLimits(plans, "fixture-small")).toEqual({ shotsPerBuild: 5 });
    expect(planStateOf(plans, "fixture-small")).toEqual({ kind: "known", name: "fixture-small" });
  });

  test("no plan, or a name no plan defines, is no limits", () => {
    expect(planLimits(plans, null)).toEqual({});
    expect(planLimits(plans, "fixture-gone")).toEqual({});
    expect(planStateOf(plans, null)).toEqual({ kind: "none" });
    expect(planStateOf(plans, "fixture-gone")).toEqual({ kind: "unknown", name: "fixture-gone" });
  });
});
