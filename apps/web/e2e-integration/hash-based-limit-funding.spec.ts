import { expect, test } from "@playwright/test";
import { Contract } from "ethers";
import { marketClient } from "@seal-pool/sdk/stark";
import {
  confirmAndFinish,
  openFundedAccount,
  walletDeposit,
} from "./fixtures/app";
import {
  config,
  environment,
  fundedWallet,
  rpc,
  units,
} from "./fixtures/environment";
import { openSwap } from "./fixtures/swap";

test("a disconnected wallet can publish a partial limit order against an existing root", async ({
  page,
  context,
}) => {
  const { wallet } = await openFundedAccount(page, context, {
    eth: "1",
    tokens: { USDC: "2000" },
  });
  await walletDeposit(page, "USDC", "2000", "idle");

  // Do what the keeper normally does as the pool grows. Only the user's
  // earlier deposit can pay for this order. No new split or commitment.
  const keeper = (await fundedWallet({}, "1")).connect(rpc);
  const pool = new Contract(
    config.sealPool.pool,
    ["function commitRoot() returns (bytes32)"],
    keeper,
  );
  await (await pool.getFunction("commitRoot")()).wait();
  await page
    .getByRole("button", {
      name: new RegExp(`Test wallet · ${wallet.address.slice(0, 6)}`),
    })
    .click();
  await page.getByRole("button", { name: "Disconnect wallet" }).click();
  const refresh = page.getByRole("button", { name: "Refresh balances" });
  await refresh.click();
  await expect(refresh).toBeEnabled({ timeout: 60_000 });

  const book = marketClient({ url: environment.relayerUrl });
  const before = new Set((await book.book()).intents.map((row) => row.id));
  const nonce = await rpc.getTransactionCount(wallet.address);
  const ticket = await openSwap(page, "Limit", "USDC", "WETH");
  await ticket.getByLabel("Swap amount", { exact: true }).fill("1000");
  await ticket.getByLabel("Buy amount (minimum receive)").fill("100");
  await ticket.getByRole("button", { name: "Review limit order" }).click();
  const review = page.getByRole("dialog", { name: "Review limit order" });
  await expect(review).toContainText("This limit order holds 2,000 USDC");
  await expect(review).not.toContainText("Split first");
  await confirmAndFinish(
    page,
    "Review limit order",
    "Place limit order",
    "Limit order published",
  );

  await expect
    .poll(
      async () =>
        (await book.book()).intents.some(
          (row) =>
            !before.has(row.id) &&
            BigInt(row.intent.terms.sellShares) === units("USDC", "1000"),
        ),
      { timeout: 30_000 },
    )
    .toBe(true);
  expect(await rpc.getTransactionCount(wallet.address)).toBe(nonce);
});
