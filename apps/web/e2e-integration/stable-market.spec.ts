import { expect, test } from "@playwright/test";
import { Interface } from "ethers";
import { ROUTE_SOLVER_ABI } from "@seal-pool/sdk/stark";
import {
  openFundedAccount,
  walletDeposit,
  confirmAndFinish,
  overviewBalance,
  closeReceipt,
} from "./fixtures/app";
import {
  environment,
  rpc,
  transactionsSince,
  config,
  units,
} from "./fixtures/environment";
import { openSwap } from "./fixtures/swap";
import policy from "../../../config/intent-routing.ethereum.json" with { type: "json" };

for (const [sell, buy, amount, token] of [
  ["USDT", "USDC", "10000", policy.via[2]],
  ["USDC", "WETH", "100000", policy.via[1]],
] as const)
  test(`public ${sell} sale for ${buy} settles through the reference filler`, async ({
    page,
    context,
  }) => {
    await openFundedAccount(page, context, {
      eth: "1",
      tokens: { [sell]: amount },
    });
    await walletDeposit(page, sell, amount);
    const from = await rpc.getBlockNumber();
    const ticket = await openSwap(page, "Swap", sell, buy);
    await ticket.getByRole("textbox", { name: "Swap amount" }).fill(amount);
    await expect(
      ticket.getByRole("button", { name: "Review swap" }),
    ).toBeEnabled({ timeout: 120000 });
    await ticket.getByRole("button", { name: "Review swap" }).click();
    await confirmAndFinish(
      page,
      "Review swap",
      /^(Submit swap|Confirm swap|Place swap|Place swap order)$/,
      "Swap filled",
      300000,
      page.getByText(new RegExp(`Received [0-9,.]+ ${buy}`)).first(),
    );
    const fills = await transactionsSince(
      from,
      (tx) => tx.to?.toLowerCase() === environment.routeSolver.toLowerCase(),
    );
    const mined = await Promise.all(fills.map((tx) => tx.wait()));
    const tx = fills[mined.findIndex((r) => r?.status === 1)];
    const [, steps] = new Interface(ROUTE_SOLVER_ABI).decodeFunctionData(
      "fill",
      tx.data,
    );
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.length).toBeLessThanOrEqual(2);
    let total = 0n;
    for (const step of steps) {
      expect(step.token).toBe(token);
      expect([
        policy.router,
        ...policy.curve.map((pool) => pool.address),
      ]).toContain(step.target);
      total += step.allowance;
    }
    expect(total).toBe(units(sell, amount));
    if ([26616381, 26616683].includes(environment.forkBlock)) {
      if (sell === "USDT")
        expect(steps[0].target).toBe(policy.curve[1].address);
      else
        expect(steps.map((step: { target: string }) => step.target)).toEqual([
          policy.router,
          policy.router,
        ]);
    }
  });

for (const [sell, buy] of [
  ["USDC", "USDT"],
  ["USDT", "USDC"],
] as const)
  test(`private ${sell} sale settles for ${buy} from maker inventory`, async ({
    page,
    context,
  }) => {
    test.skip(
      environment.maker?.mode !== "live",
      "The fork needs a live maker",
    );
    await openFundedAccount(page, context, {
      eth: "1",
      tokens: { [sell]: "30000" },
    });
    const stable = environment.maker?.stable;
    const size = stable ? "10000" : "25000";
    // Redeeming newly minted Aave shares can round down by one token unit.
    await walletDeposit(
      page,
      sell,
      stable ? "12000" : size,
      stable ? "aave" : "idle",
    );
    const from = await rpc.getBlockNumber();
    const ticket = await openSwap(page, "Private quotes", sell, buy);
    await ticket.getByRole("button", { name: "Swap settings" }).click();
    await ticket
      .getByRole("textbox", { name: "Custom maximum slippage (%)" })
      .fill("2");
    await ticket.getByRole("button", { name: "Close swap settings" }).click();
    await ticket.getByRole("textbox", { name: "Swap amount" }).fill(size);
    await ticket.getByRole("button", { name: "Get best quote" }).click();
    await expect(
      ticket.getByRole("button", { name: "Accept quote" }),
    ).toBeVisible({ timeout: 120000 });
    const review = page.getByRole("dialog", { name: "Review trade" });
    await expect(review.getByText("Spread", { exact: true })).toBeVisible();
    await expect(
      review.getByText("Network cost", { exact: true }),
    ).toBeVisible();
    await confirmAndFinish(
      page,
      "Review trade",
      "Accept quote",
      "Swap complete",
      600000,
    );
    const txs = await transactionsSince(
      from,
      (tx) =>
        tx.to?.toLowerCase() === config.sealPool.rfqAdapter!.toLowerCase(),
    );
    expect(txs.length).toBeGreaterThan(0);
    await closeReceipt(page);
    await expect(await overviewBalance(page, buy)).toContainText(buy);
    if (stable) {
      const status = await (await fetch(environment.maker!.status)).json();
      expect(status.spreadBps).toBe(5);
      expect(status.minEdgeBps).toBe(2);
      expect(status.counters.fills).toBeGreaterThan(0);
      expect(status).not.toHaveProperty("fills");
      expect(status).not.toHaveProperty("refusals");
    }
  });
