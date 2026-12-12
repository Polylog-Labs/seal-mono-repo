import { expect, test } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { accountWallet } from "./fixtures/account-wallet";
import { installPool, rpcUrl } from "./fixtures/seal-pool";
import { createAccount } from "./fixtures/account-setup";

/** Refresh buttons update balances and orders in place: their icon spins, no panel opens. */
test("Refresh updates in place without opening a panel", async ({
  page,
  context,
}) => {
  await accountWallet(context);
  await installPool(page, mock);
  await createAccount(page);
  // A click during the initial sync joins it instead of starting another read.
  await expect(page.locator(".balance-card .earning-status")).toContainText(
    "Private balance",
  );
  const balances = page.getByRole("button", {
    name: "Refresh balances",
    exact: true,
  });
  await expect(balances).toBeEnabled({ timeout: 60_000 });
  for (const button of [
    balances,
    page.locator(".orders-action").filter({ hasText: "Refresh" }),
  ]) {
    if (!(await button.count())) continue;
    const read = page.waitForRequest(
      (request) =>
        request.url() === rpcUrl &&
        [request.postDataJSON()]
          .flat()
          .some(
            (q) =>
              q.method === "eth_getLogs" &&
              q.params[0].address.toLowerCase() === mock.pool.toLowerCase(),
          ),
    );
    await button.click();
    // It refreshed: the pool's logs were read again.
    await read;
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator(".dock-panel:not([hidden])")).toHaveCount(0);
    await expect(button).toBeEnabled();
  }
});
