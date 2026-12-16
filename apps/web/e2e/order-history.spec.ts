import { expect, test } from "./fixtures/test";
import { shot } from "./fixtures/account-setup";
import { checkOrderTabs } from "./fixtures/orders-layout";

for (const width of [1440, 390]) {
  test(`order history distinguishes cancelled and expired intents from an open order at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 950 });
    const orders = await checkOrderTabs(page);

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
