import { ZeroAddress, ZeroHash } from "ethers";
import { expect, test } from "./fixtures/test";
import { openPage } from "./fixtures/account-setup";
import { installPool } from "./fixtures/seal-pool";
import { sealAppConfig } from "../src/seal-config";
import mock from "../test-support/fork-deployment.ts";

const native = {
  id: ZeroHash,
  token: ZeroAddress,
  symbol: "ETH",
  decimals: 18,
  mode: "idle",
} as const;

for (const buy of ["ETH", "USDT"]) {
  test(`Swap starts with USDC to ${buy} and keeps a chosen direction`, async ({
    page,
  }) => {
    // Sepolia lists native ETH first. A pool with only wrapped ETH should
    // offer the stablecoin pair even when the positions are in another order.
    const pool = mock.sealPool!;
    const positions =
      buy === "ETH"
        ? [native, ...pool.positions]
        : [...pool.positions].reverse();
    await installPool(
      page,
      sealAppConfig({ ...mock, sealPool: { ...pool, positions } }),
    );
    await openPage(page, "Swap");
    const ticket = page.getByRole("region", { name: "Swap assets" });
    const from = ticket.getByRole("button", { name: "Swap from" });
    const to = ticket.getByRole("button", { name: "Swap to" });
    await expect(from).toHaveText("USDC");
    await expect(to).toHaveText(buy);
    await ticket
      .getByRole("button", { name: "Reverse swap direction" })
      .click();
    await expect(from).toHaveText(buy);
    await openPage(page, "Overview");
    await openPage(page, "Swap");
    await expect(from).toHaveText(buy);
    await expect(to).toHaveText("USDC");
  });
}
