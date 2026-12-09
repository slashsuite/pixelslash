import { SIGNED_OUT, expect, open, test } from "./fixtures";

const HELP = "https://slashslash.build/pixelslash/docs";
const CONTACT = "mailto:hello@hack-cove.com";
const TERMS = "https://slashslash.build/pixelslash/terms";
const PRIVACY = "https://slashslash.build/pixelslash/privacy";
const DPA = "https://slashslash.build/pixelslash/dpa";

test("the user menu links to the docs, support and the legal pages", async ({ page }) => {
  await open(page, "/orgs");
  await page.getByTestId("user-menu").click();
  await expect(page.getByRole("menuitem", { name: "Help" })).toHaveAttribute("href", HELP);
  await expect(page.getByRole("menuitem", { name: "Contact support" })).toHaveAttribute(
    "href",
    CONTACT,
  );
  await expect(page.getByRole("menuitem", { name: "Terms" })).toHaveAttribute("href", TERMS);
  await expect(page.getByRole("menuitem", { name: "Privacy" })).toHaveAttribute("href", PRIVACY);
  await expect(page.getByRole("menuitem", { name: "DPA" })).toHaveAttribute("href", DPA);
});

test.describe("signed out", () => {
  test.use({ storageState: SIGNED_OUT });

  test("the sign-in page links to the docs, support and the legal pages", async ({ page }) => {
    await open(page, "/");
    await expect(page.getByRole("link", { name: "Read the docs" })).toHaveAttribute("href", HELP);
    await expect(page.getByRole("link", { name: "contact support" })).toHaveAttribute(
      "href",
      CONTACT,
    );
    await expect(
      page.getByText(
        "By signing in, you accept the Terms of Service for your business and our Privacy Policy.",
      ),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "Terms of Service" })).toHaveAttribute(
      "href",
      TERMS,
    );
    await expect(page.getByRole("link", { name: "Privacy Policy" })).toHaveAttribute(
      "href",
      PRIVACY,
    );
  });
});
