import type { Locator } from "@playwright/test";
import { expect, test } from "./fixtures/test";

/** The notification of a payment that came in (fixtures/payment-toast.tsx). */
const fixture = (query = "") => `/e2e/fixtures/payment-toast.html?${query}`;

async function expectGreenRim(toast: Locator) {
  const green = await toast
    .locator(".payment-toast-title")
    .evaluate((el) => getComputedStyle(el).color);
  for (const side of ["top", "right", "bottom", "left"]) {
    await expect(toast).toHaveCSS("border-" + side + "-color", green);
    await expect(toast).toHaveCSS("border-" + side + "-style", "solid");
    await expect(toast).toHaveCSS("border-" + side + "-width", "1px");
  }
}

for (const [name, width] of [
  ["desktop", 1440],
  ["phone", 390],
  ["small phone", 320],
] as const)
  test(`a payment received is a card with its token and amount (${name})`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(fixture("dark=1"));
    const toast = page.getByRole("status");
    await expect(toast).toContainText("Payment received");
    await expectGreenRim(toast);
    // A stablecoin to the cent.
    await expect(toast.locator(".payment-toast-amount")).toHaveText(
      "+1,000.00 USDC",
    );
    await expect(toast).toContainText("It’s final: nothing to claim.");
    await expect(toast.locator(".token-badge")).toHaveCount(1);
    await page.waitForTimeout(2_000);
    // Centred: as wide as a phone's screen, a card on a desktop.
    const box = (await toast.boundingBox())!;
    expect(Math.abs(box.x * 2 + box.width - width)).toBeLessThan(2);
    expect(box.width).toBeGreaterThan(Math.min(425, width - 40));
    expect(await toast.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
    await page.screenshot({ path: testInfo.outputPath("payment-toast.png") });
  });

test("several payments share one card, each token shown once", async ({
  page,
}) => {
  await page.goto(fixture("many=1"));
  const toast = page.getByRole("status");
  await expect(toast).toContainText("2 payments received");
  await expectGreenRim(toast);
  await expect(toast).toContainText("25 USDC and 0.5 WETH");
  await expect(toast.locator(".token-badge")).toHaveCount(2);
});
