import { expect, test } from "./fixtures/test";
import deployment from "../test-support/fork-deployment";
import { FIXTURE_PASSWORD } from "./fixtures/account-access";
import { shot, unlockAccount } from "./fixtures/account-setup";
import { installPool, rpcUrl } from "./fixtures/seal-pool";

for (const width of [1440, 390]) {
  test(`order history distinguishes cancelled and expired intents from an open order at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 950 });
    await installPool(page, deployment);
    await page.evaluate(
      async (config) => {
        const path = "/e2e/fixtures/order-history-account.ts";
        const { orderHistoryAccountFixture } = await import(
          /* @vite-ignore */ path
        );
        await orderHistoryAccountFixture(config, Math.floor(Date.now() / 1000));
      },
      { ...deployment, rpcUrl },
    );
    await page.reload();
    await unlockAccount(page, FIXTURE_PASSWORD);
    const orders = page.locator(".overview-orders .orders-panel");
    await orders.getByRole("tab", { name: "Order history" }).click();
    const rows = orders.locator(".orders-table tbody tr");
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: "Cancelled" })).toHaveCount(1);
    await expect(rows.filter({ hasText: "Expired" })).toHaveCount(1);
    await orders.getByRole("tab", { name: /^Open orders/ }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("Limit");

    if (width === 390) {
      await page.evaluate(() => document.fonts.ready);
      for (const phone of [320, 390, 440]) {
        await page.setViewportSize({ width: phone, height: 844 });
        const header = orders.locator(".orders-tabs");
        const tabs = header.getByRole("tablist");
        const tools = header.locator(".orders-tools");
        const refresh = tools.getByRole("button", { name: "Refresh" });
        await expect(refresh).toBeVisible();
        const box = (await orders.boundingBox())!;
        const bar = (await tabs.boundingBox())!;
        expect(bar.x - box.x).toBeGreaterThanOrEqual(12);
        expect(box.x + box.width - bar.x - bar.width).toBeGreaterThanOrEqual(
          12,
        );
        expect(bar.y - box.y).toBeGreaterThanOrEqual(12);
        expect((await tools.boundingBox())!.y).toBeGreaterThanOrEqual(
          bar.y + bar.height,
        );
        for (const control of [
          ...(await tabs.getByRole("tab").all()),
          refresh,
        ]) {
          expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(
            44,
          );
          const lines = await control.evaluate((el) => {
            const range = document.createRange();
            range.selectNodeContents(el.lastChild!);
            return range.getClientRects().length;
          });
          expect(lines).toBe(1);
        }
        await orders.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await shot(page, "overview-orders");
      }
    }
  });
}
