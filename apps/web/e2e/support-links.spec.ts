import { SIGNED_OUT, expect, open, test } from "./fixtures";

const HELP = "https://slashslash.build/pixelslash/docs";
const CONTACT = "mailto:hello@hack-cove.com";

test("the user menu links to the docs and to support", async ({ page }) => {
  await open(page, "/orgs");
  await page.getByTestId("user-menu").click();
  await expect(page.getByRole("menuitem", { name: "Help" })).toHaveAttribute("href", HELP);
  await expect(page.getByRole("menuitem", { name: "Contact support" })).toHaveAttribute(
    "href",
    CONTACT,
  );
});

test.describe("signed out", () => {
  test.use({ storageState: SIGNED_OUT });

  test("the sign-in page links to the docs and to support", async ({ page }) => {
    await open(page, "/");
    await expect(page.getByRole("link", { name: "Read the docs" })).toHaveAttribute("href", HELP);
    await expect(page.getByRole("link", { name: "contact support" })).toHaveAttribute(
      "href",
      CONTACT,
    );
  });
});
