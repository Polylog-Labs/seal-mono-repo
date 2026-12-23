/**
 * Two equal USDC orders on a private Anvil fork, one wallet push and one
 * ERC-3009 authorization. The merchant checks the original transfer and
 * the recovered idle credit independently of the relayer's status.
 */
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import {
  Contract,
  Signature,
  TypedDataEncoder,
  Wallet,
  getAddress,
  hexlify,
  parseUnits,
  randomBytes,
  type ContractTransactionResponse,
} from "ethers";
import {
  FORK_ASSETS,
  FORK_CHAIN_ID,
  sealAccount,
  sealCli,
  startForkEnvironment,
} from "../../lib/position-fork.ts";

assert.ok(
  process.argv.slice(2).every((arg) => ["--browser", "--trade"].includes(arg)),
);
const privateTrade = process.argv.includes("--trade");
// Ignore the developer's account files and overrides even in child processes.
for (const name of [
  "SEAL_CONFIG",
  "SEAL_KEY_FILE",
  "SEAL_WORDS_FILE",
  "SEAL_DB",
  "SEAL_FEE_SPEND_KEY",
  "SEAL_SENDER_PRIVATE_KEY",
  "SEAL_RPC_URL",
])
  delete process.env[name];

const directory = await mkdtemp(
  join(await realpath(tmpdir()), "seal-payments-"),
);
const size = privateTrade ? "5100" : "100";
const gross = parseUnits(size, 6);
const token = getAddress(
  FORK_ASSETS.find((asset) => asset.symbol === "USDC")!.address,
);
const types = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

async function settle(tx: ContractTransactionResponse) {
  assert.equal((await tx.wait())?.status, 1);
  return tx.hash;
}

async function rehearse({
  config,
  rpc,
  service,
}: Awaited<ReturnType<typeof startForkEnvironment>>) {
  assert.equal(config.local, true);
  assert.equal(config.chainId, FORK_CHAIN_ID);
  assert.equal(config.relayerUrl, service.url);
  for (const origin of [config.rpcUrl, service.url, rpc._getConnection().url])
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+\/?$/);
  assert.equal(
    BigInt(await rpc.send("eth_chainId", [])),
    BigInt(FORK_CHAIN_ID),
  );

  const merchant = await sealAccount(join(directory, "receive"), 6, config);
  const cli = (...args: string[]) =>
    sealCli(merchant, ["--rpc-url", config.rpcUrl, ...args]);
  const backup = join(directory, "receive", "recovery.txt");
  await cli("account", "new", "--words-out", backup);
  const sender = await rpc.getSigner(8);
  const usdc = new Contract(
    token,
    [
      "function transfer(address,uint256) returns (bool)",
      "function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)",
      "function authorizationState(address,bytes32) view returns (bool)",
      "function DOMAIN_SEPARATOR() view returns (bytes32)",
    ],
    sender,
  );

  async function order(index: string) {
    const target = ["--asset", "USDC", "--index", index];
    const review = await cli(
      "deposit-address",
      "review",
      ...target,
      "--amount",
      size,
      "--recovery-verified",
    );
    assert.equal(review.stage, "review");
    assert.equal(review.creditMode, "idle");
    assert.equal(review.fundingRequest, undefined);
    const args: string[] = review.next[0].args;
    const changed = [...args];
    changed[changed.indexOf("--amount") + 1] = "79";
    await assert.rejects(cli(...changed), /Review again/);
    const result = await cli(...args);
    assert.equal(result.watch.state, "watching");
    const follow = result.next[1];
    assert.deepEqual(follow.requiresInput, {
      TX_HASH: "wallet.transfer.transactionHash",
    });
    assert.equal(follow.action, "deposit-address.status");
    const {
      destination,
      transaction,
      amountBaseUnits,
      chainId,
      testOnly,
      requiresApproval,
    } = result.fundingRequest;
    assert.equal(testOnly, true);
    assert.equal(requiresApproval, true);
    assert.equal(chainId, FORK_CHAIN_ID);
    assert.equal(destination, review.address);
    assert.equal(BigInt(amountBaseUnits), gross);
    assert.deepEqual(transaction, {
      to: token,
      value: "0x0",
      data: usdc.interface.encodeFunctionData("transfer", [destination, gross]),
    });
    const push = async () => {
      const tx = await sender.sendTransaction(transaction);
      assert.equal((await tx.wait())?.status, 1);
      return tx.hash;
    };
    const status = (hash: string, amount?: string) => {
      const args: string[] = [...follow.args];
      assert.ok(args.includes("TX_HASH"));
      args[args.indexOf("TX_HASH")] = hash;
      if (amount) args[args.indexOf("--amount") + 1] = amount;
      return args;
    };
    async function credit(hash: string, payer: string) {
      const end = Date.now() + 180_000;
      for (;;) {
        const receipt = await cli(...status(hash));
        if (receipt.stage === "credited") {
          const { transfer, credit } = receipt;
          assert.equal(transfer.transactionHash, hash);
          assert.equal(getAddress(transfer.from), payer);
          assert.equal(credit.mode, "idle");
          assert.equal(credit.spent, false);
          assert.equal(
            BigInt(credit.netBaseUnits) + BigInt(credit.feeBaseUnits),
            gross,
          );
          assert.equal(credit.shares, credit.netBaseUnits);
          return credit;
        }
        assert.ok(
          ["awaiting_transfer", "awaiting_sweep"].includes(receipt.stage),
        );
        assert.ok(
          Date.now() < end,
          "Missing private credit for order " + index,
        );
        await pause(2000);
      }
    }
    // A checkout server has the public deployment and merchant-provided
    // terms. Deliberately point it at nonexistent key and wallet files.
    const server = {
      key: join(directory, "no-key"),
      db: join(directory, "no-wallet"),
      deployment: merchant.deployment,
    };
    const path = join(directory, "order-" + index + ".json");
    async function verify(
      hash: string,
      payer: string,
      confirmations = 1,
      changes = {},
    ) {
      await writeFile(
        path,
        JSON.stringify({ ...result.invoiceTerms, ...changes }),
      );
      return sealCli(server, [
        "--rpc-url",
        config.rpcUrl,
        "invoice",
        "verify",
        "--terms",
        path,
        "--payer",
        payer,
        "--transfer",
        hash,
        "--confirmations",
        String(confirmations),
      ]);
    }
    return { destination, status, args, push, credit, verify };
  }

  const first = await order("0");
  const second = await order("1");
  assert.notEqual(first.destination, second.destination);

  // A separate payer has exactly the USDC price and no gas. The facilitator
  // sends the authorization to USDC. No approval or deposit contract changes.
  const payer = Wallet.createRandom();
  await settle(await usdc.transfer(payer.address, gross));
  const domain = {
    name: "USD Coin",
    version: "2",
    chainId: FORK_CHAIN_ID,
    verifyingContract: token,
  };
  assert.equal(
    TypedDataEncoder.hashDomain(domain),
    await usdc.DOMAIN_SEPARATOR(),
  );
  const now = (await rpc.getBlock("latest"))!.timestamp;
  const auth = {
    from: payer.address,
    to: second.destination,
    value: gross,
    validAfter: now - 1,
    validBefore: now + 300,
    nonce: hexlify(randomBytes(32)),
  };
  const signature = Signature.from(
    await payer.signTypedData(domain, types, auth),
  );
  const a = await first.push();
  const b = await settle(
    await usdc.transferWithAuthorization(
      auth.from,
      auth.to,
      auth.value,
      auth.validAfter,
      auth.validBefore,
      auth.nonce,
      signature.v,
      signature.r,
      signature.s,
    ),
  );
  assert.equal(await usdc.authorizationState(payer.address, auth.nonce), true);
  assert.equal(await rpc.getBalance(payer.address), 0n);
  const pushReceipt = await first.verify(a, sender.address);
  const signedReceipt = await second.verify(b, payer.address);
  assert.equal(pushReceipt.confirmed, true);
  assert.equal(signedReceipt.confirmed, true);
  assert.equal(signedReceipt.privateCredit, "unchecked");
  assert.notEqual(pushReceipt.eventId, signedReceipt.eventId);
  assert.equal(
    (await second.verify(b, payer.address)).eventId,
    signedReceipt.eventId,
  );
  assert.equal(
    (await first.verify(a, sender.address, 9999)).stage,
    "confirming",
  );
  assert.equal(
    (await second.verify(b, sender.address)).reason,
    "payer_mismatch",
  );
  assert.equal(
    (
      await first.verify(a, sender.address, 1, {
        afterBlock: pushReceipt.transfer.block,
      })
    ).reason,
    "predates_order",
  );
  assert.equal(
    (
      await first.verify(a, sender.address, 1, {
        expiresAt: Number(pushReceipt.transfer.timestamp),
      })
    ).reason,
    "late_payment",
  );
  await assert.rejects(second.verify(a, sender.address), /does not show/);
  await assert.rejects(
    first.verify(a, sender.address, 1, { amountBaseUnits: "99" }),
    /does not show/,
  );
  await assert.rejects(cli(...second.status(a)), /does not show/);
  await assert.rejects(cli(...first.status(a, "101")), /does not show/);
  const one = await first.credit(a, sender.address);
  const two = await second.credit(b, payer.address);
  assert.notEqual(one.leafIndex, two.leafIndex);
  assert.notEqual(one.commitment, two.commitment);
  await assert.rejects(cli(...first.args), /Review again/);

  // A late repeat on a reusable address can have the same commitment.
  // Its own leaf distinguishes it from the earlier order.
  const repeat = await first.push();
  const three = await first.credit(repeat, sender.address);
  assert.notEqual(three.leafIndex, one.leafIndex);
  assert.equal(
    (await first.credit(a, sender.address)).leafIndex,
    one.leafIndex,
  );
  const restored = await sealAccount(join(directory, "restore"), 7, config);
  const recover = (...args: string[]) =>
    sealCli(restored, ["--rpc-url", config.rpcUrl, ...args]);
  await recover("--words-file", backup, "account", "import", "--words");
  const result = await recover("balance", "--asset", "USDC", "--notes");
  const shares = (mode: string) =>
    result.balances.find(
      (row: { position: { mode: string } }) => row.position.mode === mode,
    ).shares;
  assert.equal(shares("aave"), "0");
  assert.equal(
    BigInt(shares("idle")),
    BigInt(one.shares) + BigInt(two.shares) + BigInt(three.shares),
  );
  assert.equal(result.notes.length, 3);
  assert.equal(
    (await recover(...second.status(b), "--chain-only")).credit.leafIndex,
    two.leafIndex,
  );
  // The same receipt can drive a read-only review on a second device.
  // Neither choosing an outcome nor receiving a deposit authorizes spending.
  const check = (goal: string, ...args: string[]) =>
    recover(
      "outcome",
      "check",
      goal,
      ...first.status(a).slice(2),
      "--confirmations",
      "1",
      ...args,
    );
  const hold = await check("privacy", "--wait", "7d");
  assert.equal(hold.stage, "holding");
  assert.equal(hold.hold.clock, "chain");
  assert.equal(hold.watch, undefined);
  assert.equal(hold.execute, false);
  const trade = await check("trade", "--buy", "WETH");
  assert.equal(trade.stage, "ready_for_review");
  assert.equal(trade.next[0].action, "rfq.quote");
  assert.equal(trade.next[0].sellShares, one.shares);
  assert.equal(trade.next[0].allowPublicFallback, false);
  assert.equal(trade.buy.symbol, "WETH");
  const earn = await check("earn", "--wait", "30d");
  assert.equal(earn.stage, "ready_for_review");
  assert.equal(earn.hold.startsAfter, "confirmed_conversion");
  assert.equal(earn.hold.seconds, "2592000");
  assert.equal(earn.next[0].action, "convert.review");
  const convert = await recover(...earn.next[0].args);
  assert.equal(convert.execute, false);
  assert.equal(convert.review.fromNote, `${one.leafIndex}:${one.commitment}`);
  assert.equal(convert.review.shares, one.shares);
  assert.equal(convert.review.source.mode, "idle");
  assert.equal(convert.review.destination.mode, "aave");
  assert.equal(convert.review.source.token, convert.review.destination.token);
  // Explicitly approve this local fork conversion and verify the new position.
  const conversion = await recover(
    ...earn.next[0].args,
    "--min-shares",
    convert.review.minShares,
    "--execute",
  );
  const updated = (await recover("balance", "--asset", "USDC")).balances;
  const converted = updated.find(
    (row: { position: { mode: string } }) => row.position.mode === "aave",
  );
  assert.ok(BigInt(converted.shares) >= BigInt(convert.review.minShares));
  assert.ok(BigInt(converted.shares) > 0n);
  const spent = await check("privacy", "--wait", "7d");
  assert.equal(spent.stage, "blocked");
  assert.equal(spent.reason, "credit_unavailable");
  const earning = await check("earn", "--wait", "30d");
  assert.equal(earning.stage, "holding");
  assert.equal(earning.credit.spent, true);
  assert.equal(earning.conversion.transactionHash, conversion.txHash);
  assert.equal(earning.conversion.shares, converted.shares);
  assert.equal(earning.conversion.position.mode, "aave");
  assert.equal(earning.conversion.depositedBaseUnits, one.netBaseUnits);
  assert.equal(earning.hold.startsAt, earning.conversion.timestamp);
  assert.equal(
    BigInt(earning.hold.endsAt) - BigInt(earning.hold.startsAt),
    2592000n,
  );
  assert.equal(earning.next[0].action, "outcome.check");
  const confirming = await recover(
    "outcome",
    "check",
    "earn",
    ...first.status(a).slice(2),
    "--confirmations",
    "10000",
    "--wait",
    "30d",
  );
  assert.equal(confirming.stage, "confirming");
  assert.equal(confirming.hold, undefined);
  assert.deepEqual(confirming.next, []);
  const separate = await recover(
    "outcome",
    "check",
    "earn",
    ...first.status(repeat).slice(2),
    "--confirmations",
    "1",
    "--wait",
    "30d",
  );
  assert.equal(separate.stage, "ready_for_review");
  assert.equal(separate.conversion, undefined);
  await assert.rejects(recover(...earn.next[0].args), /reviewed note/);
  assert.equal(
    (await recover(...first.status(repeat), "--chain-only")).credit.available,
    true,
  );
  console.log(
    "PASS: wallet push, signed USDC, keyless verification, repeat payment, idle recovery, three outcome checks and approved conversion",
  );
  if (privateTrade) {
    const { tradeAndWithdraw } = await import("./seal-private-trade.ts");
    await tradeAndWithdraw(recover, second.status(b), rpc);
  }
  if (process.argv.includes("--browser")) {
    const { watchWallet } = await import("./seal-wallet-browser.ts");
    await watchWallet(restored, config.rpcUrl, token, privateTrade);
  }
  // Move only the local fork's clock, after all time-sensitive maker work.
  await rpc.send("evm_setNextBlockTimestamp", [
    Number(earning.hold.endsAt) + 1,
  ]);
  await rpc.send("evm_mine", []);
  const complete = await check("earn", "--wait", "30d");
  assert.equal(complete.stage, "complete");
  assert.equal(complete.hold.remainingSeconds, "0");
  assert.equal(complete.conversion.shares, converted.shares);
  assert.equal(complete.conversion.available, true);
  assert.equal(
    BigInt(complete.conversion.changeBaseUnits),
    BigInt(complete.conversion.redeemableBaseUnits) -
      BigInt(complete.conversion.depositedBaseUnits),
  );
  assert.deepEqual(complete.next, []);
  console.log(
    "PASS: exact Aave position after a 30-day hold on the local fork",
  );
}

try {
  const env = await startForkEnvironment(directory, {
    web: false,
    maker: privateTrade ? "live" : "off",
    ...(privateTrade && process.env.SEAL_FORK_RPC_URL
      ? {
          upstream: process.env.SEAL_FORK_RPC_URL,
          marketRpc: process.env.SEAL_FORK_RPC_URL,
        }
      : {}),
  });
  try {
    await rehearse(env);
  } finally {
    await env.stop();
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
