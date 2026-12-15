/** Read the same venues as the Sepolia solver. No signer or token approvals. */
import assert from "node:assert/strict";
import { Contract, formatUnits, parseUnits } from "ethers";
import profile from "../../seal-pool/packages/contracts/deployments/profiles/position-sepolia.json" with { type: "json" };
import { connect } from "../lib/deploy-chain.ts";

const rpc = connect(process.env.ETHEREUM_SEPOLIA_RPC ?? profile.rpcUrl);
const { hub, assets, quoter, poolFee } = profile.solver.mockMarket;
const venue = new Contract(
  quoter,
  [
    "function getPool(address,address,uint24) view returns(address)",
    "function quoteExactInputSingle((address,address,uint256,uint24,uint160)) view returns(uint256,uint160,uint32,uint256)",
  ],
  rpc,
);

try {
  assert.equal(Number((await rpc.getNetwork()).chainId), profile.chainId);
  const block = await rpc.getBlock(
    process.argv[2] ? Number(process.argv[2]) : "latest",
  );
  assert.ok(block?.hash);
  const at = { blockTag: block.number };
  console.log("Sepolia", block.number, block.hash);
  const spokes = assets.filter((token) => token !== hub);
  assert.equal(spokes.length, profile.mockMarketPools.length);
  const usd = parseUnits("1000", 6);
  for (const [i, token] of spokes.entries()) {
    const symbol = profile.assets.find((a) => a.address === token)!.symbol;
    const address = await venue.getPool(hub, token, poolFee, at);
    assert.equal(address, profile.mockMarketPools[i]);
    const pool = new Contract(
      address,
      [
        "function token0() view returns(address)",
        "function token1() view returns(address)",
        "function reserve0() view returns(uint112)",
        "function reserve1() view returns(uint112)",
      ],
      rpc,
    );
    const [a, b, r0, r1] = await Promise.all([
      pool.token0(at),
      pool.token1(at),
      pool.reserve0(at),
      pool.reserve1(at),
    ]);
    assert.deepEqual([a, b].sort(), [hub, token].sort());
    const [usdc, units]: bigint[] = a === hub ? [r0, r1] : [r1, r0];
    assert.ok(usdc > 0n && units > 0n);
    console.log(symbol, formatUnits(usdc, 6), "USDC in reserve");
    for (const forward of [true, false]) {
      const [input, output, x, y] = forward
        ? ([hub, token, usdc, units] as const)
        : ([token, hub, units, usdc] as const);
      const amount = (usd * x) / usdc;
      const [out] = await venue.quoteExactInputSingle(
        [input, output, amount, poolFee, 0],
        at,
      );
      const net = (amount * BigInt(1_000_000 - poolFee)) / 1_000_000n;
      assert.ok(out > 0n);
      assert.equal(out, (y * net) / (x + net));
      // Spot moves from y/x to (y-out)/(x+amount). Limit each leg to
      // half a basis point so even a two-pool route stays below one.
      const before = y * (x + amount);
      const change = before - (y - out) * x;
      const direction = forward ? "buy" : "sell";
      console.log(
        direction,
        symbol,
        Number((change * 100_000_000n) / before) / 10_000,
        "bp",
      );
      assert.ok(
        change * 20_000n < before,
        `${symbol} ${direction} needs more liquidity`,
      );
    }
  }
  assert.equal((await rpc.getBlock(block.number))?.hash, block.hash);
} catch (error) {
  console.error(
    error instanceof assert.AssertionError
      ? error.message
      : "Sepolia market read failed",
  );
  process.exitCode = 1;
} finally {
  rpc.destroy();
}
