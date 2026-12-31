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
  test(`mainnet deposits skip the signup warning before ${action} on mobile`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/e2e/fixtures/exchange-deposit-network.html?${route}`);
    await expect(page.getByRole("button", { name: action })).toBeEnabled();
    await expect(
      page.getByText(/without warranty|idle withdrawals|experimental software/),
    ).toHaveCount(0);
  });
}
