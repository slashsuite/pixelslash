import { expect, expectHydrated, open, test } from "./fixtures";
import { sql } from "./d1";

const VIEWER = "(SELECT id FROM users WHERE login = 'e2e-octocat')";

/** Deleting an org from its Members tab: an owner's control, confirmed by typing the org's name. */
test("an owner deletes an org by typing its name, and a member sees no way to", async ({
  page,
  provision,
}) => {
  const { orgId, orgName } = await provision({ org: "Doomed Co" });
  const control = page.getByRole("button", { name: "Delete organization" });

  // A member has no control at all.
  sql(`UPDATE members SET role = 'member' WHERE org_id = '${orgId}' AND user_id = ${VIEWER}`);
  await open(page, `/orgs?org=${orgId}&tab=members`);
  await expect(page.getByTestId("member-row")).toHaveCount(1);
  await expect(control).toHaveCount(0);

  sql(`UPDATE members SET role = 'owner' WHERE org_id = '${orgId}' AND user_id = ${VIEWER}`);
  await open(page, `/orgs?org=${orgId}&tab=members`);
  await control.click();
  const dialog = page.getByRole("dialog");
  const name = dialog.getByLabel(`Type ${orgName} to confirm`);
  await name.fill("Doomed");
  await dialog.getByRole("button", { name: "Delete organization" }).click();
  await expect(dialog).toContainText(`Type ${orgName} exactly to delete it.`);

  await name.fill(orgName);
  await dialog.getByRole("button", { name: "Delete organization" }).click();
  await expect(dialog).toHaveCount(0);
  await expectHydrated(page);
  await expect(page.getByText(orgName)).toHaveCount(0);
  // Gone for good: its link lands on another org, or on none.
  await open(page, `/orgs?org=${orgId}`);
  await expect(page.getByText(orgName)).toHaveCount(0);
});
