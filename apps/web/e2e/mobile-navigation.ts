import type { Page } from "@playwright/test";

export async function navigateMobile(page: Page, name: string) {
  const navigation = page.getByRole("navigation", {
    name: "Mobile navigation",
  });
  const button = navigation.getByRole("button", {
    name: name === "Shielded transfers" ? "Transfers" : name,
    exact: true,
  });
  if (await button.count()) {
    await button.click();
    return;
  }
  await navigation.getByRole("button", { name: "More", exact: true }).click();
  await page
    .getByRole("dialog", { name: "More", exact: true })
    .getByRole("button", { name, exact: true })
    .click();
}
