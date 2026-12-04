import { readFile } from "node:fs/promises";
import { expect, open, test } from "./fixtures";
import { sql } from "./d1";

const VIEWER = "(SELECT id FROM users WHERE login = 'e2e-octocat')";

/** An owner downloads the org as JSON from its Members tab; a member has no control and is refused. */
test("an owner downloads the org's export, and a member sees no control and gets a 403", async ({
  page,
  provision,
}) => {
  const { orgId, orgName } = await provision({ org: "Export Co" });
  const control = page.getByRole("link", { name: "Export JSON" });

  await open(page, `/orgs?org=${orgId}&tab=members`);
  const [download] = await Promise.all([page.waitForEvent("download"), control.click()]);
  expect(download.suggestedFilename()).toBe(
    `${orgName.toLowerCase().replaceAll(" ", "-")}-export.json`,
  );
  const body: unknown = JSON.parse(await readFile(await download.path(), "utf8"));
  expect(body).toMatchObject({ version: 1, org: { id: orgId, name: orgName } });
  expect(body).toHaveProperty("projects");

  sql(`UPDATE members SET role = 'member' WHERE org_id = '${orgId}' AND user_id = ${VIEWER}`);
  await open(page, `/orgs?org=${orgId}&tab=members`);
  await expect(page.getByTestId("member-row")).toHaveCount(1);
  await expect(control).toHaveCount(0);
  const refused = await page.request.get(`/orgs/${orgId}/export.json`);
  expect(refused.status()).toBe(403);
});
