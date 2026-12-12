import { expect, test } from "./fixtures/test";

const fixture = "/e2e/fixtures/sent-payments.html";
const shots = process.env.SEAL_SENT_PAYMENTS_SHOTS;

for (const width of [1440, 390]) {
  test(`sent payments are a table to pass on by hand at ${width}px: copy the link or download the file`, async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto(fixture);
    const table = page.getByRole("region", { name: "Sent payments" });
    await expect(table.getByRole("table")).toBeVisible();
    // One row per payment.
    const rows = table.locator("tbody tr");
    await expect(rows).toHaveCount(3);

    const waiting = rows.filter({ hasText: "0.02 WBTC" });
    await expect(waiting).toContainText("Payment 1");
    await expect(waiting).toContainText("Alice");
    await expect(waiting).toContainText("Awaiting recipient");
    await expect(waiting).toContainText("0x256a15b9…e6ea6870");

    await waiting.getByRole("button", { name: "Copy link" }).click();
    await expect(waiting.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(
      new URL(await page.evaluate(() => navigator.clipboard.readText())).hash,
    ).toMatch(/^#payment=/);
    await waiting
      .getByRole("button", { name: /^Download file\s+Payment 1$/ })
      .click();
    expect(
      await page.evaluate(
        () => (window as unknown as { downloads: number[] }).downloads,
      ),
    ).toEqual([1]);

    // Unclaimed past its window: the sender can take it back.
    const late = rows.filter({ hasText: "Payment 3" });
    await expect(late).toContainText("Ready to reclaim");
    await late.getByRole("button", { name: "Reclaim" }).click();
    expect(
      await page.evaluate(
        () => (window as unknown as { reclaims: number[] }).reclaims,
      ),
    ).toEqual([3]);
    await expect(waiting.getByRole("button", { name: "Reclaim" })).toHaveCount(
      0,
    );

    // Not confirmed yet: nothing to pass on.
    const confirming = rows.filter({ hasText: "Payment 2" });
    await expect(confirming).toContainText("Awaiting confirmation");
    await expect(
      confirming.getByRole("button", { name: "Copy link" }),
    ).toHaveCount(0);
    await expect(
      confirming.getByRole("button", { name: /^Download file\s+Payment 2$/ }),
    ).toBeDisabled();

    // Nothing spills sideways, on a phone too.
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    if (shots)
      await page.screenshot({ path: `${shots}/sent-payments-${width}.png` });
  });
}
