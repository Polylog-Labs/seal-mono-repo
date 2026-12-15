import { expect, test } from "./fixtures/test";

test("the Sepolia deposit address says what to send beside the mobile QR and copy button", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/e2e/fixtures/exchange-deposit-network.html");
  const address = page.locator(".exchange-deposit-address");
  await expect(
    address.getByText("Send test USDC on Sepolia to this address"),
  ).toBeVisible();
  await expect(
    address.getByRole("img", { name: "QR code of the deposit address" }),
  ).toBeVisible();
  await expect(address.getByText(/Ethereum \(ERC-20\)/)).toHaveCount(0);
  await address.getByRole("button", { name: "Copy address" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    await address.locator("code").innerText(),
  );
});

for (const [route, action] of [
  ["mainnet", "Copy address"],
  ["review", "Confirm deposit"],
]) {
  test(`the mainnet risk notice appears before ${action} on mobile`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/e2e/fixtures/exchange-deposit-network.html?${route}`);
    const note = page.getByRole("note").filter({ hasText: "without warranty" });
    await expect(note).toHaveText(
      "SEAL is provided as is, without warranty. You could lose all your funds. SEAL will not reimburse losses.",
    );
    await expect(note).toBeVisible();
    const issuer = page
      .getByRole("note")
      .filter({ hasText: "idle withdrawals" });
    await expect(issuer).toBeVisible();
    await expect(
      issuer.locator("xpath=following::button").filter({ hasText: action }),
    ).toHaveCount(1);
    const button = page.getByRole("button", { name: action });
    await expect(button).toBeEnabled();
    await expect(
      note.locator("xpath=following::button").filter({ hasText: action }),
    ).toHaveCount(1);
  });
}
