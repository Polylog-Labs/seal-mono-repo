import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  Contract,
  Interface,
  ZeroAddress,
  getAddress,
  parseEther,
} from "ethers";
import poolAbi from "../../../seal-pool/packages/sdk/src/abi/SealPool.json" with { type: "json" };
import {
  closeReceipt,
  confirmAndFinish,
  dock,
  walletDeposit,
} from "./fixtures/app";
import {
  addressOf,
  balances,
  nav,
  person,
  REVIEW,
  send,
} from "./fixtures/batch";
import { config, environment, rpc } from "./fixtures/environment";

// These browser contexts create recovery words. The public evidence consists of chain receipts.
test.use({ trace: "off", screenshot: "off" });

const poolAbiReader = new Interface(poolAbi);

test("the built Ethereum wallet deposits, pays another holder and withdraws through its initialized relayer", async ({
  browser,
  request,
}) => {
  test.skip(
    process.env.SEAL_ETHEREUM_BOOTSTRAP !== "1",
    "Requires the Ethereum release build and an initialized chain-1 relayer",
  );
  expect(config.chainId).toBe(1);
  const source = JSON.parse(
    await readFile(process.env.SEAL_APP_INTEGRATION!, "utf8"),
  );
  const pool = getAddress(config.sealPool.pool);
  const health = await request.get(environment.relayerUrl + "/relay/health");
  expect(health.ok()).toBe(true);
  const status = await health.json();
  expect(status.ok).toBe(true);
  expect(source.release.sourceCommit).toMatch(/^[0-9a-f]{40}$/);
  expect(status.commit).toMatch(/^[0-9a-f]{7,40}$/);
  expect(source.release.sourceCommit.startsWith(status.commit)).toBe(true);
  expect(status.version).toEqual(expect.stringMatching(/\S/));
  expect(Number(status.chainId)).toBe(1);
  expect(getAddress(status.pool)).toBe(pool);
  const infoResponse = await request.get(
    environment.relayerUrl + "/relay/info",
  );
  expect(infoResponse.ok()).toBe(true);
  const info = await infoResponse.json();
  expect(Number(info.chainId)).toBe(1);
  expect(getAddress(info.pool)).toBe(pool);
  expect(info.mode).toBe("profitable");
  const ids = (positions: { id: string }[]) =>
    positions.map((p) => BigInt(p.id).toString()).sort();
  expect(ids(info.positions)).toEqual(ids(config.sealPool.positions));
  const executor = getAddress(info.relayer);
  expect(executor).toBe(source.expectedExecutor);

  async function receipt(event: string, after: number, sender: string) {
    const logs = await rpc.getLogs({
      address: pool,
      topics: [poolAbiReader.getEvent(event)!.topicHash],
      fromBlock: after + 1,
      toBlock: "latest",
    });
    expect(logs).toHaveLength(1);
    const tx = await rpc.getTransactionReceipt(logs[0].transactionHash);
    expect(tx?.status).toBe(1);
    expect(tx?.to).toBe(pool);
    expect(tx?.from).toBe(getAddress(sender));
    return {
      args: poolAbiReader.parseLog(logs[0])!.args,
      record: {
        hash: tx!.hash,
        block: tx!.blockNumber,
        blockHash: tx!.blockHash,
        from: tx!.from,
        to: tx!.to,
        gasUsed: tx!.gasUsed.toString(),
        status: tx!.status,
      },
    };
  }

  const alice = await person(browser);
  const bob = await person(browser);
  try {
    const start = await rpc.getBlockNumber();
    await walletDeposit(alice.page, "ETH", "1", "idle");
    const deposit = await receipt("Deposit", start, alice.wallet.address);
    expect(deposit.args.amount).toBe(parseEther("1"));
    expect(deposit.args.shares).toBe(deposit.args.amount);

    await send(alice.page, "0.25", await addressOf(bob.page), "Direct");
    await confirmAndFinish(
      alice.page,
      REVIEW,
      /^Confirm (transfer|payment)$/,
      /Payment sent|Transfer sent/,
    );
    const spend = await receipt("Transact", deposit.record.block, executor);
    await nav(bob.page, "Overview");
    await expect(async () => {
      await bob.page.getByRole("button", { name: "Refresh balances" }).click();
      await expect(balances(bob.page)).toContainText("0.25 ETH", {
        timeout: 8_000,
      });
    }).toPass({ timeout: 180_000 });

    const balanceBefore = await rpc.getBalance(bob.wallet.address);
    await bob.page
      .getByRole("button", { name: "Withdraw ETH" })
      .first()
      .click();
    const withdraw = dock(bob.page).getByRole("dialog", { name: "Withdraw" });
    await withdraw.getByRole("textbox", { name: /^Amount/ }).fill("0.1");
    await withdraw.getByRole("button", { name: /^To / }).click();
    await withdraw.getByRole("option", { name: /Test wallet/ }).click();
    await withdraw.getByRole("button", { name: "Review withdrawal" }).click();
    await confirmAndFinish(
      bob.page,
      "Review withdrawal",
      "Confirm withdrawal",
      "Withdrawal complete",
    );
    const payout = await receipt("Payout", spend.record.block, executor);
    const paid = (await rpc.getBalance(bob.wallet.address)) - balanceBefore;
    expect(payout.args.recipient).toBe(bob.wallet.address);
    expect(payout.args.assets).toBe(parseEther("0.1"));
    expect(paid).toBe(payout.args.assets - payout.args.fee);
    expect(paid).toBeGreaterThan(0n);
    await closeReceipt(alice.page);
    await walletDeposit(alice.page, "ETH", "0.2", "aave");
    const supply = await receipt(
      "Deposit",
      payout.record.block,
      alice.wallet.address,
    );
    const position = config.sealPool.positions.find(
      (p) => p.symbol === "ETH" && p.mode === "aave",
    )!;
    expect(supply.args.positionId).toBe(BigInt(position.id));
    expect(supply.args.amount).toBe(parseEther("0.2"));
    expect(supply.args.shares).toBeGreaterThan(0n);
    const atSupply = { blockTag: supply.record.block };
    const weth = getAddress(source.config.sealPool.weth);
    const aTokenAddress = await new Contract(pool, poolAbi, rpc).aTokenOf(
      weth,
      atSupply,
    );
    expect(aTokenAddress).not.toBe(ZeroAddress);
    const aToken = new Contract(
      aTokenAddress,
      [
        "function UNDERLYING_ASSET_ADDRESS() view returns(address)",
        "function POOL() view returns(address)",
        "function balanceOf(address) view returns(uint256)",
      ],
      rpc,
    );
    expect(await aToken.UNDERLYING_ASSET_ADDRESS(atSupply)).toBe(weth);
    expect(await aToken.POOL(atSupply)).toBe(
      getAddress(source.config.aavePool),
    );
    const reserveBefore: bigint = await aToken.balanceOf(pool, {
      blockTag: supply.record.block - 1,
    });
    const reserveAfter: bigint = await aToken.balanceOf(pool, atSupply);
    expect(reserveAfter - reserveBefore).toBeGreaterThanOrEqual(
      supply.args.amount - 1n,
    );

    expect(alice.problems).toEqual([]);
    expect(bob.problems).toEqual([]);
    await writeFile(
      join(dirname(process.env.SEAL_APP_INTEGRATION!), "receipts.json"),
      JSON.stringify(
        {
          environment: "Local chain-1 Anvil fork",
          fork: source.config.fork,
          release: source.release,
          walletEntrySha256: source.entrySha256,
          walletConfig: source.config,
          pool,
          relayer: {
            chainId: Number(info.chainId),
            pool: getAddress(info.pool),
            mode: info.mode,
            serviceCommit: status.commit,
            serviceVersion: status.version,
            executor,
            transport: info.transport,
            infoSha256: createHash("sha256")
              .update(await infoResponse.body())
              .digest("hex"),
            positions: info.positions,
          },
          deposit: {
            ...deposit.record,
            amountWei: deposit.args.amount.toString(),
          },
          aaveDeposit: {
            ...supply.record,
            positionId: position.id,
            amountWei: supply.args.amount.toString(),
            aToken: aTokenAddress,
            reserveBalanceBeforeWei: reserveBefore.toString(),
            reserveBalanceAfterWei: reserveAfter.toString(),
          },
          transfer: {
            ...spend.record,
            receivedWei: parseEther("0.25").toString(),
          },
          withdrawal: {
            ...payout.record,
            grossWei: payout.args.assets.toString(),
            feeWei: payout.args.fee.toString(),
            receivedWei: paid.toString(),
          },
        },
        null,
        2,
      ) + "\n",
    );
    await closeReceipt(bob.page);
  } finally {
    await Promise.all([alice.context.close(), bob.context.close()]);
  }
});
