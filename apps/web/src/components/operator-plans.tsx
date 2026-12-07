import {
  Button,
  Select,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
  Text,
} from "@slashsuite/ui-react";
import { useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { formatNumber } from "#/lib/format";
import type { PlanState } from "#/lib/plans";
import { type OperatorPlanRow, type OperatorPlans, saveOperatorOrgPlan } from "#/server/plan-fns";
import { HealthSection } from "./operator-health-parts";

/**
 * The plans section of `/_admin`: each live org, its plan and its usage this UTC month, and the
 * control that sets or clears the plan. Owners never see it. Usage is counted, not enforced.
 */

function PlanLabel({ plan }: { plan: PlanState }) {
  if (plan.kind === "none")
    return (
      <Text as="span" tone="muted">
        No plan
      </Text>
    );
  if (plan.kind === "known") return <Text as="span">{plan.name}</Text>;
  return (
    <Text as="span" tone="danger">
      {plan.name} (unknown: no limits)
    </Text>
  );
}

function PlanRow({
  org,
  names,
  hydrated,
}: {
  org: OperatorPlanRow;
  names: string[];
  hydrated: boolean;
}) {
  const router = useRouter();
  const saved = org.plan.kind === "none" ? "" : org.plan.name;
  const [chosen, setChosen] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await saveOperatorOrgPlan({ data: { orgId: org.id, plan: chosen } });
      await router.invalidate();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <TableRow data-testid="admin-plan-row">
      <TableCell>{org.name}</TableCell>
      <TableCell>
        <PlanLabel plan={org.plan} />
      </TableCell>
      <TableCell numeric>{formatNumber(org.usage.builds)}</TableCell>
      <TableCell numeric>{formatNumber(org.usage.shots)}</TableCell>
      <TableCell numeric>{formatNumber(org.usage.changedShots)}</TableCell>
      <TableCell>
        <Select
          aria-label={`Plan for ${org.name}`}
          value={chosen}
          disabled={!hydrated}
          onChange={(e) => setChosen(e.target.value)}
          items={[
            { value: "", label: "No plan" },
            ...(org.plan.kind === "unknown" ? [{ value: saved, label: `${saved} (unknown)` }] : []),
            ...names.map((n) => ({ value: n, label: n })),
          ]}
        />
        {error && (
          <div role="alert">
            <Text tone="danger">{error}</Text>
          </div>
        )}
      </TableCell>
      <TableCell>
        <Button
          variant="outline"
          disabled={!hydrated || chosen === saved}
          busy={busy && "Saving…"}
          onClick={() => void save()}
        >
          Save
        </Button>
      </TableCell>
    </TableRow>
  );
}

export function OperatorPlansView({
  plans,
  hydrated,
}: {
  plans: OperatorPlans;
  hydrated: boolean;
}) {
  const month = new Date(plans.monthStart).toLocaleDateString("en", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  return (
    <HealthSection
      title="Plans"
      note={`Each org's plan and what it used in ${month} (UTC): delivered builds, their shots, and the shots whose diff found a change. No plan, or a name the deployment does not define, is no limits.${plans.names.length === 0 ? " This deployment defines no plans." : ""}`}
      testId="admin-plans"
    >
      {plans.orgs.length === 0 ? (
        <Text tone="muted">No org yet.</Text>
      ) : (
        <Table label="Plans and usage">
          <TableHead>
            <TableRow>
              <TableHeaderCell>Org</TableHeaderCell>
              <TableHeaderCell>Plan</TableHeaderCell>
              <TableHeaderCell numeric>Builds</TableHeaderCell>
              <TableHeaderCell numeric>Shots</TableHeaderCell>
              <TableHeaderCell numeric>Changed shots</TableHeaderCell>
              <TableHeaderCell>Set plan</TableHeaderCell>
              <TableHeaderCell>
                <span className="sr-only">Save</span>
              </TableHeaderCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {plans.orgs.map((org) => (
              <PlanRow
                key={`${org.id}:${org.plan.kind === "none" ? "" : org.plan.name}`}
                org={org}
                names={plans.names}
                hydrated={hydrated}
              />
            ))}
          </TableBody>
        </Table>
      )}
    </HealthSection>
  );
}
