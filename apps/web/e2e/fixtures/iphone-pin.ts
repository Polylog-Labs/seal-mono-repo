import { expect, type Locator } from "@playwright/test";

export const TEST_PIN = "017294";

export async function enterPin(dock: Locator, value = TEST_PIN) {
  for (const name of value)
    await dock
      .locator(".pin-keys")
      .getByRole("button", { name, exact: true })
      .click();
}

export async function confirmPin(dock: Locator, value = TEST_PIN) {
  await expect(
    dock.getByRole("heading", { name: "Create a six-digit PIN" }),
  ).toBeVisible();
  await enterPin(dock, value);
  await expect(
    dock.getByRole("heading", { name: "Confirm your PIN" }),
  ).toBeVisible();
  await enterPin(dock, value);
}
