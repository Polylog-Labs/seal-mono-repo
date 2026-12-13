import assert from "node:assert/strict";
import { test } from "node:test";
import { AbiCoder, type TransactionRequest } from "ethers";
import { ethereumRelayOracles } from "../../lib/ethereum-relay-oracles.ts";
import {
  minimumPriceWindow,
  priceSecondsLeft,
  selectForkBlock,
} from "../support/fork-prices.ts";

const [eth] = ethereumRelayOracles().nativeUsd;
const valid = [7n, 100n, 999n, 1000n, 7n] as const;

test("a price window is optional and cannot exceed the native feed's lifetime", () => {
  assert.equal(minimumPriceWindow(undefined), 0);
  assert.equal(minimumPriceWindow("1"), 1);
  assert.equal(
    minimumPriceWindow(String(eth.maxAgeSeconds)),
    eth.maxAgeSeconds,
  );
  for (const value of [
    "",
    "0",
    "1.5",
    " 60",
    "-1",
    "1e2",
    String(eth.maxAgeSeconds + 1),
  ])
    assert.throws(
      () => minimumPriceWindow(value),
      /SEAL_FORK_MIN_PRICE_SECONDS/,
    );
});

test("use the later clock even when the selected block itself has a fresh price", () => {
  const end = 1000 + eth.maxAgeSeconds;
  assert.equal(priceSecondsLeft(eth, valid, 1000, end - 1), 1);
  assert.equal(priceSecondsLeft(eth, valid, end, 1001), 0);
  assert.equal(priceSecondsLeft(eth, valid, 1000, end + 1), -1);
});

test("the two recovery quotes crossed the wallet limit after the fork", () => {
  // ETH/USD on block 26,616,888, followed by two local Anvil block times.
  const id = 129127208515966898798n;
  const round = [id, 146404296832n, 0n, 1797109655n, id] as const;
  const origin = 1797111383;
  assert.equal(
    priceSecondsLeft(eth, round, origin, origin),
    eth.maxAgeSeconds - 1728,
  );
  for (const [time, age] of [
    [1797113688, 4033],
    [1797113832, 4177],
  ])
    assert.equal(
      priceSecondsLeft(eth, round, origin, time),
      eth.maxAgeSeconds - age,
    );
});

test("reject incomplete rounds and updates after the selected block", () => {
  for (const round of [
    [7n, 0n, 999n, 1000n, 7n],
    [7n, 100n, 0n, 0n, 7n],
    [7n, 100n, 999n, 1001n, 7n],
    [7n, 100n, 999n, 1000n, 6n],
  ] as const)
    assert.throws(
      () => priceSecondsLeft(eth, round, 1000, 1010),
      /Invalid price round/,
    );
});

test("ordinary pinned runs need no price reads, and a missing or mismatched block fails before pricing", async () => {
  const offline = {
    provider: null,
    async getBlock() {
      assert.fail("unexpected block query");
    },
  };
  assert.equal(await selectForkBlock(offline, "42", undefined), 42);
  await assert.rejects(selectForkBlock(offline, "-1", "20"), /SEAL_FORK_BLOCK/);
  await assert.rejects(
    selectForkBlock(
      { provider: null, getBlock: async () => null },
      undefined,
      "20",
    ),
    /Missing Ethereum fork block finalized/,
  );
  const other = {
    provider: null,
    getBlock: async () => ({ number: 43, hash: "0x01", timestamp: 1000 }),
  };
  await assert.rejects(
    selectForkBlock(other, "42", "20"),
    /Missing Ethereum fork block 42/,
  );
  assert.equal(await selectForkBlock(other, undefined, undefined), 43);
});

test("both prices must cover the requested duration at the selected block", async (t) => {
  const now = 1_800_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: now * 1000 });
  const usdc = Object.values(ethereumRelayOracles().assets).find(
    (asset) => asset.symbol === "USDC",
  )?.usd[0];
  assert.ok(usdc);
  const updates = new Map([
    [eth.address.toLowerCase(), now],
    [usdc.address.toLowerCase(), now - usdc.maxAgeSeconds + 60],
  ]);
  const tags: (number | string)[] = [];
  const seen: string[] = [];
  const source = {
    provider: null,
    async getBlock(tag: number | string) {
      tags.push(tag);
      return { hash: "0x01", number: 42, timestamp: now };
    },
    async call({ to, data, blockTag }: TransactionRequest) {
      assert.equal(blockTag, 42);
      assert.equal(data, "0xfeaf968c");
      const address = String(to).toLowerCase();
      seen.push(address);
      const updated = updates.get(address);
      assert.ok(updated);
      return AbiCoder.defaultAbiCoder().encode(
        ["uint80", "int256", "uint256", "uint256", "uint80"],
        [7, 100, updated, updated, 7],
      );
    },
  };
  assert.equal(await selectForkBlock(source, undefined, "60"), 42);
  assert.deepEqual(seen.sort(), [...updates.keys()].sort());
  await assert.rejects(selectForkBlock(source, "42", "61"), /has 60 s left/);
  assert.deepEqual(tags, ["finalized", 42]);
});
