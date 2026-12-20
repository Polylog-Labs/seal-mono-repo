import { SEAL_POOL } from "@seal-pool/sdk/stark";
import { toBeHex, ZeroHash } from "ethers";
import { expect, type Page } from "./test";
import deployment from "../../test-support/fork-deployment";
import { FIXTURE_PASSWORD } from "./account-access";
import { unlockAccount } from "./account-setup";
import { emptySealPool, installPool, rpcUrl } from "./seal-pool";

/** Exercise a short history and a long list through the actual wallet UI. */
export async function checkOrderTabs(page: Page) {
  await installPool(page, deployment);
  const { nullifiers, transactionHash } = await page.evaluate(
    async (config) => {
      const path = "/e2e/fixtures/order-history-account.ts";
      const { orderHistoryAccountFixture } = await import(
        /* @vite-ignore */ path
      );
      return orderHistoryAccountFixture(config, Math.floor(Date.now() / 1000));
    },
    { ...deployment, rpcUrl },
  );
  // The wallet only treats the cancellation as final once it sees the notes spent.
  const spend = SEAL_POOL.encodeEventLog("Transact", [
    ...nullifiers,
    toBeHex(101, 32),
    toBeHex(102, 32),
    toBeHex(103, 32),
    0,
    ZeroHash,
    ZeroHash,
  ]);
  await emptySealPool(page, deployment, undefined, [
    { ...spend, transactionHash },
  ]);
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  const orders = page.locator(".overview-orders .orders-panel");
  const table = orders.locator(".orders-table");
  const rows = table.locator("tbody tr");
  await expect(rows).toHaveCount(7);
  await page.evaluate(() => document.fonts.ready);
  const initial = await orders.boundingBox();
  const visible = await table.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return Array.from(el.querySelectorAll("tbody tr"), (row) => {
      const rect = row.getBoundingClientRect();
      return rect.bottom <= box.bottom + 0.5 && rect.top >= box.top;
    });
  });
  expect(visible).toEqual([true, true, true, true, true, false, false]);
  const header = table.locator("thead");
  const top = (await header.boundingBox())!.y;
  await table.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  expect(await table.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  expect((await header.boundingBox())!.y).toBeCloseTo(top, 0);
  await orders.getByRole("tab", { name: "Order history" }).click();
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: "Cancelled" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "Expired" })).toHaveCount(1);
  expect((await orders.boundingBox())!.height).toBe(initial!.height);
  await orders.getByRole("tab", { name: /^Open orders/ }).click();
  await expect(rows).toHaveCount(7);
  expect(await table.evaluate((el) => el.scrollTop)).toBe(0);
  await expect(rows.first()).toContainText("Limit");
  return orders;
}
