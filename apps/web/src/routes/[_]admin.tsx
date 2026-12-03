import { createFileRoute } from "@tanstack/react-router";
import { Breadcrumbs, PageHeader, Stack } from "@slashsuite/ui-react";
import { Page, useHydrated } from "#/components/ui";
import { OperatorHealthView } from "#/components/operator-health";
import { OperatorPlansView } from "#/components/operator-plans";
import { getOperatorHealth } from "#/server/admin";
import { getOperatorPlans } from "#/server/plan-fns";
import { titled } from "#/lib/page-title";

/**
 * The operator's health page (PS-330): a 404 for anyone not on `PIXELSLASH_ADMIN_LOGINS`. A report of
 * several sections, not an index of records, so it is a `PageHeader` over a `Stack` rather than
 * `ListLayout`. The health sections are read-only; the plans section below them sets an org's plan.
 */
export const Route = createFileRoute("/_admin")({
  loader: async () => {
    const [health, plans] = await Promise.all([getOperatorHealth(), getOperatorPlans()]);
    return { health, plans };
  },
  head: () => titled("Operator health"),
  component: OperatorHealthPage,
});

function OperatorHealthPage() {
  const { health, plans } = Route.useLoaderData();
  const hydrated = useHydrated();
  return (
    <Page>
      <PageHeader
        breadcrumbs={<Breadcrumbs items={["Operator health"]} />}
        title="Operator health"
      />
      <Stack>
        <OperatorHealthView health={health} />
      </Stack>
      <Stack>
        <OperatorPlansView plans={plans} hydrated={hydrated} />
      </Stack>
    </Page>
  );
}
