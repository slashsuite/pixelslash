// @vitest-environment happy-dom
import { describe, expect, test, vi } from "vitest";
import { noUsage } from "#/db/usage";
import type { PlanState } from "#/lib/plans";
import { render, screen } from "#/test/render";
import { OperatorPlansView } from "./operator-plans";

vi.mock("#/server/env", () => import("#/test/render").then((m) => m.serverEnv));
vi.mock("#/server/session", () => import("#/test/render").then((m) => m.serverSession));

/** The section with one org on `plan`; the plan names are made up. */
async function openPlans(plan: PlanState) {
  const names = ["fixture-large", "fixture-small"];
  const orgs = [{ id: "o1", name: "Acme", plan, usage: noUsage() }];
  const { user } = await render(
    <OperatorPlansView plans={{ names, monthStart: "2026-12-01T00:00:00.000Z", orgs }} hydrated />,
  );
  return {
    user,
    select: screen.getByRole("combobox", { name: "Plan for Acme" }),
    save: screen.getByRole("button", { name: "Save" }),
  };
}

describe("the operator's plan picker", () => {
  test("a stored plan the deployment does not define is the selected option, and only a change can be saved", async () => {
    const { user, select, save } = await openPlans({ kind: "unknown", name: "fixture-gone" });
    const stored = screen.getByRole("option", { name: "fixture-gone (unknown)" });
    expect(stored).toHaveProperty("selected", true);
    expect(save).toHaveProperty("disabled", true);

    await user.selectOptions(select, "No plan");
    expect(save).toHaveProperty("disabled", false);

    await user.selectOptions(select, "fixture-gone (unknown)");
    expect(save).toHaveProperty("disabled", true);
  });
});
