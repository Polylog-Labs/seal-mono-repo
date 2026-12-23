import { expect, test } from "@playwright/test";
import { Contract, Interface, getAddress, parseEther } from "ethers";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import poolAbi from "../../../seal-pool/packages/sdk/src/abi/SealPool.json" with { type: "json" };
import { confirmAndFinish, dock, walletDeposit } from "./fixtures/app";
import { balances, nav, person } from "./fixtures/batch";
import { config, environment, rpc } from "./fixtures/environment";

test.use({ trace: "off", screenshot: "off" });

test("a holder withdraws ETH with the configured Ethereum relayer offline", async ({
  browser,
}) => {
  test.skip(
    process.env.SEAL_ETHEREUM_BOOTSTRAP !== "offline-exit",
    "Requires the loopback Ethereum wallet with its relayer offline",
  );
  const file = process.env.SEAL_APP_INTEGRATION!;
  const source = JSON.parse(await readFile(file, "utf8"));
  expect(config.chainId).toBe(1);
  const health = new URL("/relay/health", environment.relayerUrl);
  async function outage() {
    try {
      const reply = await fetch(health, {
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
      });
      expect([502, 503, 504]).toContain(reply.status);
      return { status: reply.status };
    } catch (err) {
      if (
        err instanceof TypeError &&
        (err.cause as NodeJS.ErrnoException)?.code === "ECONNREFUSED"
      )
        return { error: "ECONNREFUSED" };
      throw err;
    }
  }
  const before = await outage();
  const holder = await person(browser);
  try {
    const successfulRelayResponses: number[] = [];
    holder.context.on("response", (reply) => {
      if (new URL(reply.url()).origin === health.origin && reply.ok())
        successfulRelayResponses.push(reply.status());
    });
    const pool = getAddress(config.sealPool.pool);
    const abi = new Interface(poolAbi);
    const contract = new Contract(pool, poolAbi, rpc);
    const start = await rpc.getBlockNumber();
    await walletDeposit(holder.page, "ETH", "0.25", "idle");
    const deposits = await contract.queryFilter(
      contract.filters.Deposit(),
      start + 1,
    );
    expect(deposits).toHaveLength(1);
    const deposit = deposits[0];
    const depositReceipt = await deposit.getTransactionReceipt();
    expect(depositReceipt.status).toBe(1);
    expect(depositReceipt.from).toBe(holder.wallet.address);
    expect(abi.parseLog(deposit)!.args.amount).toBe(parseEther("0.25"));
    await nav(holder.page, "Overview");
    await expect(balances(holder.page)).toContainText("0.25 ETH", {
      timeout: 120_000,
    });
    await holder.page
      .getByRole("button", { name: "Unshield ETH" })
      .first()
      .click();
    const withdraw = dock(holder.page).getByRole("dialog", {
      name: "Unshield",
    });
    await withdraw.getByRole("textbox", { name: /^Amount/ }).fill("0.1");
    await withdraw.getByRole("button", { name: /^To / }).click();
    await withdraw.getByRole("option", { name: /Test wallet/ }).click();
    await withdraw.getByRole("button", { name: "Review unshielding" }).click();
    const review = dock(holder.page).getByRole("dialog", {
      name: "Review unshielding",
    });
    const direct = review.getByRole("button", {
      name: "My wallet",
      exact: true,
    });
    if (await direct.count()) await direct.click();
    await confirmAndFinish(
      holder.page,
      "Review unshielding",
      "Confirm unshielding",
      "Unshielding complete",
    );

    const payouts = await contract.queryFilter(
      contract.filters.Payout(),
      depositReceipt.blockNumber + 1,
    );
    expect(payouts).toHaveLength(1);
    const receipt = await payouts[0].getTransactionReceipt();
    expect(receipt.status).toBe(1);
    expect(receipt.from).toBe(holder.wallet.address);
    expect(receipt.to).toBe(pool);
    const payout = abi.parseLog(payouts[0])!.args;
    expect(payout.recipient).toBe(holder.wallet.address);
    expect(payout.assets).toBe(parseEther("0.1"));
    expect(payout.fee).toBe(0n);
    const previous = receipt.blockNumber - 1;
    const balanceBefore = await rpc.getBalance(holder.wallet.address, previous);
    const balanceAfter = await rpc.getBalance(
      holder.wallet.address,
      receipt.blockNumber,
    );
    expect(balanceAfter - balanceBefore + receipt.fee).toBe(payout.assets);
    const spends = receipt.logs.filter(
      (log) =>
        getAddress(log.address) === pool &&
        log.topics[0] === abi.getEvent("Transact")!.topicHash,
    );
    expect(spends).toHaveLength(1);
    const nullifiers = spends[0].topics.slice(1);
    expect(nullifiers).toHaveLength(2);
    const spentState = await Promise.all(
      nullifiers.map(async (nullifier) => ({
        nullifier,
        before: await contract.nullifierSpent(nullifier, {
          blockTag: previous,
        }),
        after: await contract.nullifierSpent(nullifier, {
          blockTag: receipt.blockNumber,
        }),
      })),
    );
    for (const state of spentState) {
      expect(state.before).toBe(false);
      expect(state.after).toBe(true);
    }
    const after = await outage();
    expect(successfulRelayResponses).toEqual([]);
    const report = {
      environment: "Local chain-1 Anvil fork",
      fork: source.config.fork,
      release: source.release,
      walletEntrySha256: source.entrySha256,
      pool,
      holder: holder.wallet.address,
      relayer: {
        before,
        after,
        successfulResponses: successfulRelayResponses.length,
      },
      deposit: {
        hash: depositReceipt.hash,
        block: depositReceipt.blockNumber,
        blockHash: depositReceipt.blockHash,
      },
      withdrawal: {
        hash: receipt.hash,
        block: receipt.blockNumber,
        blockHash: receipt.blockHash,
        from: receipt.from,
        to: receipt.to,
        gasUsed: String(receipt.gasUsed),
        gasCostWei: String(receipt.fee),
        payoutWei: String(payout.assets),
        relayerFeeWei: String(payout.fee),
        balanceBeforeWei: String(balanceBefore),
        balanceAfterWei: String(balanceAfter),
        nullifiers: spentState,
      },
    };
    await writeFile(
      join(dirname(file), "receipts.json"),
      JSON.stringify(report, null, 2) + "\n",
    );
  } finally {
    await holder.context.close();
  }
});
