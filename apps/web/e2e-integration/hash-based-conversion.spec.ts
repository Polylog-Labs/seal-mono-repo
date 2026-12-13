import { expect, test } from "@playwright/test";
import { Contract, EventLog } from "ethers";
import { CONVERT_ADAPTER_ABI, SEAL_POOL_ABI } from "@seal-pool/sdk/stark";
import {
  confirmAndFinish,
  dock,
  openFundedAccount,
  overviewBalance,
  walletDeposit,
} from "./fixtures/app";
import { config, environment, forkAddress, rpc } from "./fixtures/environment";

for (const [symbol, deposit] of [
  ["ETH", "1"],
  ["USDC", "1000"],
] as const) {
  test(`the intent service sponsors earning on private ${symbol}`, async ({
    page,
    context,
  }) => {
    const { wallet } = await openFundedAccount(page, context, {
      eth: "3",
      tokens: symbol === "USDC" ? { USDC: deposit } : undefined,
    });
    await walletDeposit(page, symbol, deposit, "idle");
    const balances = await overviewBalance(page, symbol);
    const nonce = await rpc.getTransactionCount(wallet.address);
    const fromBlock = await rpc.getBlockNumber();
    const executor = (
      await (await fetch(`${environment.relayerUrl}/relay/info`)).json()
    ).relayer;
    const adapter = new Contract(
      forkAddress("convertAdapter"),
      CONVERT_ADAPTER_ABI,
      rpc,
    );
    const sealPool = new Contract(config.sealPool.pool, SEAL_POOL_ABI, rpc);
    const positions = config.sealPool.positions as {
      symbol: string;
      mode: string;
      id: string;
    }[];
    const idle = positions.find(
      (p) => p.symbol === symbol && p.mode === "idle",
    )!;
    const aave = positions.find(
      (p) => p.symbol === symbol && p.mode === "aave",
    )!;

    await balances
      .getByRole("button", { name: `Earn yield on ${symbol}` })
      .click();
    const earn = dock(page);
    await expect(
      earn.getByRole("radio", { name: /ZK Intent Service/ }),
    ).toBeChecked();
    await earn.getByRole("button", { name: "Review conversion" }).click();
    await expect(earn.getByText("Relay fee", { exact: true })).toBeVisible();
    await expect(
      earn.getByText("Expected after fees", { exact: true }),
    ).toBeVisible();
    await confirmAndFinish(
      page,
      "Review · Earn with Aave",
      "Generate conversion proof",
      "Conversion complete",
      120_000,
    );

    const [event] = await adapter.queryFilter(
      adapter.filters.Converted(idle.id, aave.id),
      fromBlock,
    );
    expect(event).toBeInstanceOf(EventLog);
    if (!(event instanceof EventLog))
      throw new Error("Missing conversion event");
    const tx = await event.getTransaction();
    expect(tx.from.toLowerCase()).toBe(executor.toLowerCase());
    expect(await rpc.getTransactionCount(wallet.address)).toBe(nonce);
    const action = adapter.interface.decodeFunctionData("convert", tx.data);
    const payout = (
      await sealPool.queryFilter(
        sealPool.filters.Payout(idle.id),
        event.blockNumber,
        event.blockNumber,
      )
    ).find((log) => log.transactionHash === tx.hash);
    if (!(payout instanceof EventLog))
      throw new Error("Missing conversion payout");
    expect(action.fee).toBeGreaterThan(0n);
    expect(action.fee).toBe(payout.args.fee);
    expect(event.args.amount).toBe(payout.args.assets - payout.args.fee);
    await expect(balances.getByText("Earning", { exact: true })).toBeVisible();
  });
}
