import { Interface, ZeroAddress, solidityPacked, toBeHex } from "ethers";
import { expect, it, vi } from "vitest";
import {
  decodeSwapPath,
  quoteUniswapV3,
  sealSwapPaths,
  sharedSwapQuoteSession,
  swapMinimumReceived,
  swapQuoteSession,
  type SealQuoteRpc,
  type SealSwapRoute,
} from "./quote";

const address = (n: number) => toBeHex(n, 20);
const [tokenIn, tokenOut, middle, factory, quoter, first, second] = [
  1, 2, 3, 4, 5, 6, 7,
].map(address);
const pools: SealSwapRoute[] = [
  { pool: first, tokenA: tokenIn, tokenB: middle, fee: 500 },
  { pool: second, tokenA: tokenOut, tokenB: middle, fee: 3000 },
];
const deployment = { chainId: 1n, factory, quoter, pools };
const path = solidityPacked(
  ["address", "uint24", "address", "uint24", "address"],
  [tokenIn, 500, middle, 3000, tokenOut],
);
const request = {
  uniswapPool: first,
  tokenIn,
  tokenOut,
  path,
  amountIn: 1_000_000n,
  slippageBps: 50,
  maxAgeSeconds: 120,
};
const block = { number: 42, hash: toBeHex(42, 32), timestamp: 500 };
const abi = new Interface([
  "function getPool(address,address,uint24) view returns (address)",
  "function factory() view returns (address)",
  "function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)",
  "function quoteExactInputSingle((address,address,uint256,uint24,uint160)) returns (uint256,uint160,uint32,uint256)",
]);

// The first hop trades toward the higher address. The second trades back
// toward the lower address. Both spot prices are 4 in token1/token0 units.
function market() {
  const price = 2n << 96n;
  const settings = { factory, price, atLimit: false };
  const traded: bigint[] = [];
  const rpc = {
    send: vi.fn(async () => "0x1"),
    getBlock: vi.fn<SealQuoteRpc["getBlock"]>(async () => block),
    call: vi.fn<SealQuoteRpc["call"]>(async ({ to, data, blockTag }) => {
      expect(blockTag).toBe(42);
      const call = abi.parseTransaction({ data })!;
      const reply = (...args: unknown[]) =>
        abi.encodeFunctionResult(call.name, args);
      switch (call.name) {
        case "factory":
          expect(to).toBe(quoter);
          return reply(settings.factory);
        case "getPool":
          expect(to).toBe(factory);
          expect(call.args[1]).toBe(
            call.args[0] === tokenIn ? middle : tokenOut,
          );
          return reply(call.args[0] === tokenIn ? first : second);
        case "slot0":
          expect([first, second]).toContain(to);
          return reply(settings.price, 0, 0, 1, 1, 0, true);
        case "quoteExactInputSingle": {
          expect(to).toBe(quoter);
          const [from, , amount, fee, limit] = call.args[0];
          expect(fee).toBe(from === tokenIn ? 500n : 3000n);
          expect(limit < price).toBe(from === tokenIn);
          traded.push(amount);
          return reply(
            from === tokenIn ? 3_990_000n : 984_321n,
            settings.atLimit ? limit : price,
            0,
            60_000n,
          );
        }
        default:
          throw new Error("Unexpected call");
      }
    }),
  };
  return { rpc, settings, traded };
}

it("prices both hops at one block, passes on the first fill and sums the gas", async () => {
  const { rpc, traded } = market();
  const quote = await quoteUniswapV3(rpc, deployment, request);
  expect(traded).toEqual([1_000_000n, 3_990_000n]);
  expect(quote).toMatchObject({
    block,
    chainId: 1n,
    expiresAt: 620n,
    assetsOut: 984_321n,
    minAssetsOut: 979_399n,
    dexGasEstimate: 120_000n,
    // 999500 * 4, less 0.30% and divided by 4, gives 996501 before price impact.
    priceImpactBps: ((996_501n - 984_321n) * 10_000n) / 996_501n,
  });
  expect(rpc.getBlock.mock.calls).toEqual([["latest"], [42]]);
});

it("shares identical reads but rechecks the canonical block on every review", async () => {
  const { rpc } = market();
  const session = swapQuoteSession(rpc);
  await quoteUniswapV3(session, deployment, request);
  const calls = rpc.call.mock.calls.length;
  rpc.getBlock.mockResolvedValueOnce({ ...block, hash: toBeHex(43, 32) });
  await expect(quoteUniswapV3(session, deployment, request)).rejects.toThrow(
    /block changed/,
  );
  expect(rpc.call).toHaveBeenCalledTimes(calls);
  expect(rpc.send).toHaveBeenCalledOnce();
  expect(rpc.getBlock.mock.calls).toEqual([["latest"], [42], [42]]);
});

it("limits sharing while typing to one provider and less than a second", () => {
  const { rpc } = market();
  const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
  try {
    const review = sharedSwapQuoteSession(rpc);
    clock.mockReturnValue(1999);
    expect(sharedSwapQuoteSession(rpc)).toBe(review);
    expect(sharedSwapQuoteSession(market().rpc)).not.toBe(review);
    clock.mockReturnValue(2000);
    expect(sharedSwapQuoteSession(rpc)).not.toBe(review);
  } finally {
    clock.mockRestore();
  }
});

it.each([
  [{ price: 0n }, /not initialized/],
  [{ factory: address(8) }, /noncanonical/],
  [{ atLimit: true }, /full fill is unavailable/],
] as const)("does not offer a market quote for %o", async (change, message) => {
  const { rpc, settings } = market();
  Object.assign(settings, change);
  await expect(quoteUniswapV3(rpc, deployment, request)).rejects.toThrow(
    message,
  );
});

it("stops before pricing on a different network or without a canonical head", async () => {
  const { rpc } = market();
  rpc.send.mockResolvedValueOnce("0xa");
  await expect(quoteUniswapV3(rpc, deployment, request)).rejects.toThrow(
    /wrong chain/,
  );
  rpc.getBlock.mockResolvedValueOnce(null);
  await expect(quoteUniswapV3(rpc, deployment, request)).rejects.toThrow(
    /block is unavailable/,
  );
  expect(rpc.call).not.toHaveBeenCalled();
});

it("drops the quote when the user cancels during a pool read", async () => {
  const { rpc } = market();
  const controller = new AbortController();
  rpc.call.mockImplementationOnce(async () => {
    controller.abort(new Error("Cancelled review"));
    return "0x";
  });
  await expect(
    quoteUniswapV3(rpc, deployment, request, controller.signal),
  ).rejects.toThrow("Cancelled review");
});

it("enumerates the approved graph in both directions with at most three hops", () => {
  const last = address(8);
  const extended = [
    ...pools,
    { pool: address(9), tokenA: tokenOut, tokenB: last, fee: 100 },
  ];
  expect(sealSwapPaths(pools, tokenIn, tokenOut)).toEqual([{ path, pools }]);
  expect(decodeSwapPath(path)).toEqual([
    { tokenIn, tokenOut: middle, fee: 500 },
    { tokenIn: middle, tokenOut, fee: 3000 },
  ]);
  expect(
    decodeSwapPath(sealSwapPaths(extended, last, tokenIn)[0].path).map(
      (hop) => hop.fee,
    ),
  ).toEqual([100, 3000, 500]);
  const long = [
    ...extended,
    { pool: address(11), tokenA: last, tokenB: address(12), fee: 100 },
  ];
  expect(sealSwapPaths(long, tokenIn, address(12))).toEqual([]);
  const cycle = solidityPacked(
    ["address", "uint24", "address", "uint24", "address"],
    [tokenIn, 500, middle, 500, tokenIn],
  );
  expect(() => decodeSwapPath(cycle)).toThrow(/Cyclic/);
  expect(() => decodeSwapPath(path.slice(0, -2))).toThrow(/hop count/);
  expect(() => decodeSwapPath("0x!")).toThrow(/Invalid swap path/);
  expect(() => sealSwapPaths(pools, ZeroAddress, middle)).toThrow(/address/);
});

it("bounds route discovery and rejects ambiguous or unconfigured trades before any reads", async () => {
  const { rpc } = market();
  const many = Array.from({ length: 129 }, (_, i) => ({
    ...pools[0],
    fee: i + 1,
    pool: address(i + 32),
  }));
  expect(() => sealSwapPaths(many, tokenIn, middle)).toThrow(/Too many/);
  expect(sealSwapPaths(many.slice(0, 128), tokenIn, middle)).toHaveLength(32);
  await expect(
    quoteUniswapV3(
      rpc,
      { ...deployment, pools: [...pools, pools[0]] },
      request,
    ),
  ).rejects.toThrow(/ambiguous/);
  await expect(
    quoteUniswapV3(rpc, deployment, { ...request, path: "0x" }),
  ).rejects.toThrow(/approved swap route/);
  for (const change of [
    { amountIn: 0n },
    { amountIn: 1n << 255n },
    { maxAgeSeconds: 0 },
    { maxAgeSeconds: 0.5 },
  ]) {
    await expect(
      quoteUniswapV3(rpc, deployment, { ...request, ...change }),
    ).rejects.toThrow(/Invalid swap quote request/);
  }
  expect(rpc.send).not.toHaveBeenCalled();
});

it("floors the minimum exactly for every accepted basis point value at the uint256 boundary", () => {
  const amount = (1n << 256n) - 1n;
  for (let bps = 0; bps < 10_000; bps++) {
    const target = amount * BigInt(10_000 - bps);
    const lower = swapMinimumReceived(amount, bps) * 10_000n;
    if (lower > target || target >= lower + 10_000n)
      throw new Error("Incorrect minimum at " + bps + " bps");
  }
  for (const bps of [-1, 0.5, 10_000])
    expect(() => swapMinimumReceived(100n, bps)).toThrow(/slippage/);
  for (const value of [0n, 1n << 256n])
    expect(() => swapMinimumReceived(value, 0)).toThrow(/output/);
  expect(() => swapMinimumReceived(1n, 1)).toThrow(/too small/);
});

it("rejects zero-address hops, out-of-range pool fees and identical assets", async () => {
  const bad = solidityPacked(
    ["address", "uint24", "address"],
    [tokenIn, 500, ZeroAddress],
  );
  expect(() => decodeSwapPath(bad)).toThrow(/address/);
  for (const fee of [-1, 0.5, 1_000_000]) {
    expect(() =>
      sealSwapPaths([{ ...pools[0], fee }], tokenIn, middle),
    ).toThrow(/pool fee/);
  }
  const { rpc } = market();
  await expect(
    quoteUniswapV3(rpc, deployment, { ...request, tokenOut: tokenIn }),
  ).rejects.toThrow(/must differ/);
  expect(rpc.send).not.toHaveBeenCalled();
});

it("quotes a direct pool without a path and floors favorable price impact at zero", async () => {
  const { rpc } = market();
  const quote = await quoteUniswapV3(rpc, deployment, {
    ...request,
    path: undefined,
    tokenOut: middle,
    amountIn: 900_000n,
  });
  expect(quote.assetsOut).toBe(3_990_000n);
  expect(quote.priceImpactBps).toBe(0n);
  expect(decodeSwapPath("0x")).toEqual([]);
});

it("rejects a deployment without a chain id before using a provider", async () => {
  const { rpc } = market();
  await expect(
    quoteUniswapV3(rpc, { ...deployment, chainId: 0n }, request),
  ).rejects.toThrow(/quote chain/);
  expect(rpc.send).not.toHaveBeenCalled();
});
