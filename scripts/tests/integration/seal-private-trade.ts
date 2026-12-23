/** Test a private maker settlement and an exact proceeds withdrawal on Anvil. */
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { Contract, Wallet, parseUnits, type JsonRpcProvider } from "ethers";
import { FORK_CHAIN_ID } from "../../lib/position-fork.ts";

export async function tradeAndWithdraw(
  cli: (...args: string[]) => Promise<any>,
  status: string[],
  rpc: JsonRpcProvider,
) {
  assert.equal(
    BigInt(await rpc.send("eth_chainId", [])),
    BigInt(FORK_CHAIN_ID),
  );
  const start = await cli(
    "outcome",
    "check",
    "trade",
    ...status.slice(2),
    "--confirmations",
    "1",
    "--buy",
    "WETH",
  );
  assert.equal(start.stage, "ready_for_review");
  const makers = await cli("rfq", "makers");
  assert.equal(makers.makers.length, 1);
  const review = await cli(...start.next[0].args);
  assert.equal(review.stage, "review");
  assert.equal(review.allowPublicFallback, false);
  assert.equal(review.sell.symbol, "USDC");
  assert.equal(review.buy.symbol, "WETH");
  assert.deepEqual(review.inputLeaves, [start.credit.leafIndex]);
  const entered = BigInt(start.credit.shares);
  // A 5,100 USDC deposit swept alone loses at most 3 USDC in fees.
  // At this magnitude the app's two-significant-digit bucket spans 100 USDC.
  assert.ok(entered >= 5097_000000n && entered <= 5100_000000n);
  const bucket = (entered / 100_000000n) * 100_000000n;
  assert.equal(parseUnits(review.sellAmount, 6), bucket);
  assert.equal(parseUnits(review.remainingAmount, 6), entered - bucket);
  const request: string[] = review.next[0].args;
  assert.ok(request.includes("--request"));
  const changed = request.map((arg) =>
    arg === review.reviewId ? "0x" + "11".repeat(32) : arg,
  );
  await assert.rejects(cli(...changed), /Review again/);
  const quote = await cli(...request);
  assert.equal(quote.stage, "quoted");
  assert.equal(quote.execute, false);
  assert.equal((await cli(...request)).tradeHash, quote.tradeHash);
  assert.equal(quote.sellShares, bucket.toString());
  const received = BigInt(quote.receiveShares);
  assert.equal(parseUnits(quote.receiveAmount, 18), received);
  assert.ok(received > 0n);
  assert.equal(
    (await cli("rfq", "accept", quote.tradeHash)).receiveShares,
    quote.receiveShares,
  );
  await assert.rejects(
    cli(
      "rfq",
      "accept",
      quote.tradeHash,
      "--min-receive",
      "999999",
      "--execute",
    ),
    /minimum/,
  );
  const submit: string[] = quote.next[0].args;
  const sent = await cli(...submit);
  assert.equal(sent.stage, "submitted");
  assert.equal(sent.settled, false);
  await assert.rejects(cli(...submit), /already has a proof/);
  // Simulate losing the submission response. All subsequent checks use
  // only the original trade hash and the private wallet, in new processes.
  const check = () =>
    cli("rfq", "status", quote.tradeHash, "--confirmations", "1");
  const end = Date.now() + 180_000;
  let result = await check();
  while (result.stage === "awaiting_settlement" && Date.now() < end) {
    await pause(2000);
    result = await check();
  }
  assert.equal(result.stage, "settled");
  assert.equal(result.settled, true);
  assert.equal(result.credit.shares, quote.receiveShares);
  assert.equal(result.credit.position.symbol, "WETH");
  assert.equal(result.credit.available, true);
  const token = new Contract(
    result.credit.position.token,
    ["function balanceOf(address) view returns (uint256)"],
    rpc,
  );
  const fresh = Wallet.createRandom().address;
  const withdraw: string[] = result.next[0].args.map((v: string) =>
    v === "DESTINATION" ? fresh : v,
  );
  assert.ok(withdraw.includes("--from-note"));
  const payout = await cli(...withdraw);
  assert.equal(payout.execute, false);
  assert.equal(payout.review.shares, quote.receiveShares);
  assert.equal(await token.balanceOf(fresh), 0n);
  await cli(...withdraw, "--min-assets", payout.review.minAssets, "--execute");
  assert.equal(await token.balanceOf(fresh), received);
  const spent = await check();
  assert.equal(spent.stage, "credit_unavailable");
  assert.equal(spent.credit.spent, true);
  assert.deepEqual(spent.next, []);
  console.log(
    "PASS: recovered deposit, private maker quote, exact settlement, fresh-address withdrawal and replay checks",
  );
}
