import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { test } from "node:test";
import {
  AbstractProvider,
  Contract,
  Interface,
  Network,
  type TransactionReceipt,
  type TransactionRequest,
  ZeroAddress,
} from "ethers";
import poolAbi from "../../../seal-pool/packages/sdk/src/abi/SealPool.json" with { type: "json" };
import profile from "../../../seal-pool/packages/contracts/deployments/profiles/ethereum.json" with { type: "json" };
import { ethereumRelayOracles } from "../../lib/ethereum-relay-oracles.ts";
import { ethereumLaunchPositions } from "../../lib/ethereum-listings.ts";
import {
  registerTestPositions,
  sealListings,
  sealPositions,
  type SealListing,
} from "../../lib/seal-deployment.ts";

test("the Ethereum launch plan gives the Aave WETH reserve to native ETH", () => {
  const positions = ethereumLaunchPositions();
  assert.deepEqual(
    positions.map(({ symbol, mode, decimals }) => [symbol, mode, decimals]),
    [
      ["ETH", "aave", 18],
      ["ETH", "idle", 18],
      ["USDC", "aave", 6],
      ["USDC", "idle", 6],
      ["USDT", "aave", 6],
      ["USDT", "idle", 6],
      ["WETH", "idle", 18],
      ["WBTC", "idle", 8],
      ["wstETH", "idle", 18],
      ["wstETH", "aave", 18],
      ["EURC", "idle", 6],
      ["EURC", "aave", 6],
    ],
  );
  assert.equal(new Set(positions.map((p) => p.id)).size, positions.length);
});

test("launch listings pair each reserve with idle custody and a fee price", () => {
  const positions = ethereumLaunchPositions();
  const { assets } = ethereumRelayOracles();
  const pins = new Set(Object.keys(profile.deployment.codeHashes.contracts));
  const reserves = new Set<string>();
  for (const asset of profile.assets) {
    const price = assets[asset.address.toLowerCase()];
    assert.ok(pins.has(asset.address), asset.symbol);
    assert.equal(price.symbol, asset.symbol);
    assert.equal(price.decimals, asset.decimals);
    assert.ok(price.nativeWrapped || price.usd.length > 0, asset.symbol);
    if (!asset.modes.includes("aave")) continue;
    assert.ok(asset.aToken && pins.has(asset.aToken), asset.symbol);
    assert.ok(!reserves.has(asset.aToken), asset.symbol);
    reserves.add(asset.aToken);
    const token = asset.symbol === "WETH" ? ZeroAddress : asset.address;
    const modes = positions
      .filter((p) => p.token === token)
      .map((p) => p.mode)
      .sort();
    assert.deepEqual(modes, ["aave", "idle"], asset.symbol);
  }
});

test("position IDs encode 12 mode bytes followed by the 20 token bytes", () => {
  const seed = process.env.SEAL_TEST_SEED ?? "positions-v1";
  for (let i = 0; i < 256; ++i) {
    const sample = hash("sha256", `${seed}/${i}`, "buffer");
    const address = "0x" + sample.subarray(0, 20).toString("hex");
    const asset: SealListing = {
      symbol: "ASSET",
      address,
      decimals: sample[20] % 19,
      modes: sample[21] % 2 ? ["idle", "aave"] : ["aave", "idle"],
    };
    const positions = sealPositions(sealListings([asset], ZeroAddress));
    const replay = `seed ${seed}, case ${i}`;
    assert.deepEqual(
      positions[0],
      {
        token: ZeroAddress,
        symbol: "ETH",
        mode: "idle",
        decimals: 18,
        id: "0x" + "0".repeat(64),
      },
      replay,
    );
    assert.equal(positions.length, 3, replay);
    for (const [index, mode] of asset.modes.entries()) {
      const prefix = mode === "idle" ? "0".repeat(24) : "0".repeat(23) + "1";
      assert.deepEqual(
        positions[index + 1],
        {
          token: address,
          symbol: "ASSET",
          mode,
          decimals: asset.decimals,
          id: "0x" + prefix + address.slice(2),
        },
        replay,
      );
    }
  }
});

test("each test registration reads its position at the receipt block", async () => {
  const abi = new Interface(poolAbi);
  const address = "0x" + "12".repeat(20);
  const token = "0x" + "34".repeat(20);
  const reads: [number, bigint][] = [];
  class LocalPool extends AbstractProvider {
    async getNetwork() {
      return Network.from(31337);
    }
    async call(tx: TransactionRequest) {
      assert.equal(tx.to, address);
      const [id] = abi.decodeFunctionData("registered", tx.data!);
      reads.push([Number(tx.blockTag), id]);
      return abi.encodeFunctionResult("registered", [true]);
    }
  }
  const pool = new Contract(address, abi, new LocalPool());
  const modes: bigint[] = [];
  const positions = await registerTestPositions(
    pool,
    [{ symbol: "TEST", address: token, decimals: 6, modes: ["idle", "aave"] }],
    async (name, kind, tx) => {
      assert.equal(kind, "call");
      assert.equal(tx.to, address);
      const [asset, mode] = abi.decodeFunctionData(
        "registerPosition",
        tx.data!,
      );
      assert.equal(asset, token);
      assert.equal(
        name,
        mode === 0n ? "Register TEST idle" : "Register TEST aave",
      );
      modes.push(mode);
      return {
        status: 1,
        blockNumber: 100 + modes.length,
      } as TransactionReceipt;
    },
  );
  assert.deepEqual(modes, [0n, 1n]);
  assert.deepEqual(reads, [
    [101, BigInt(token)],
    [102, BigInt(token) + 2n ** 160n],
  ]);
  assert.deepEqual(
    positions.map((p) => BigInt(p.id)),
    reads.map(([, id]) => id),
  );
});
