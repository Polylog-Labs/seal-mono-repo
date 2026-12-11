import type { Page } from "@playwright/test";
import * as utils from "ethers";
import ethereum from "../public/preview-config.json" with { type: "json" };
import base from "../public/preview-base-config.json" with { type: "json" };

const abi = new utils.Interface([
  "function factory() view returns(address)",
  "function getPool(address,address,uint24) view returns(address)",
  "function slot0() view returns(uint160 sqrtPriceX96,int24 tick,uint16 observationIndex,uint16 observationCardinality,uint16 observationCardinalityNext,uint8 feeProtocol,bool unlocked)",
  "function quoteExactOutputSingle((address tokenIn,address tokenOut,uint256 amount,uint24 fee,uint160 sqrtPriceLimitX96)) returns(uint256 amountIn,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns(uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
]);
function sqrt(n: bigint): bigint {
  let x = n,
    y = (n + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (n / x + x) / 2n;
  }
  return x;
}
const prices: Record<string, bigint> = {
  USDC: 1n,
  USDT: 1n,
  WETH: 3500n,
  WBTC: 100000n,
  wstETH: 4200n,
  DAI: 1n,
  EURC: 1n,
  PYUSD: 1n,
  XAUT: 2600n,
};

/** Deterministic RPC responses exercise the production quote calculation without external services. */
export async function serveSwapQuotes(
  page: Pick<Page, "route">,
  failed = false,
) {
  for (const config of [ethereum, base]) {
    await page.route(config.rpcUrl + "**", async (route) => {
      if (failed) return route.fulfill({ status: 503, body: "Unavailable" });
      const request = route.request().postDataJSON();
      const { method, params, id } = request;
      let result: unknown;
      const token = (address: string) =>
        config.tokens.find(
          (t) => t.address.toLowerCase() === address.toLowerCase(),
        )!;
      const price = (first: string, second: string) => {
        const a = token(first),
          b = token(second);
        return sqrt(
          ((1n << 192n) * prices[a.symbol] * 10n ** BigInt(b.decimals)) /
            (prices[b.symbol] * 10n ** BigInt(a.decimals)),
        );
      };
      if (method === "eth_chainId") result = utils.toQuantity(config.chainId);
      else if (method === "eth_blockNumber") result = "0x100";
      else if (method === "eth_getBlockByNumber")
        result = {
          number: "0x100",
          hash: "0x" + "11".repeat(32),
          parentHash: "0x" + "22".repeat(32),
          timestamp: utils.toQuantity(Math.floor(Date.now() / 1000)),
          nonce: "0x0000000000000000",
          difficulty: "0x0",
          gasLimit: "0x3938700",
          gasUsed: "0x0",
          extraData: "0x",
          transactions: [],
          miner: "0x" + "33".repeat(20),
        };
      else if (method === "eth_call") {
        const call = abi.parseTransaction({ data: params[0].data });
        // A read this fixture doesn't serve, such as a price oracle, reverts.
        if (!call)
          return route.fulfill({
            json: {
              jsonrpc: "2.0",
              id,
              error: { code: 3, message: "execution reverted" },
            },
          });
        let values: unknown[];
        if (call.name === "factory") values = [config.marketSwap.factory];
        else if (call.name === "getPool") {
          const [a, b, fee] = call.args;
          const pool = config.marketSwap.pools.find(
            (p) =>
              p.fee === Number(fee) &&
              [p.tokenA.toLowerCase(), p.tokenB.toLowerCase()].includes(
                a.toLowerCase(),
              ) &&
              [p.tokenA.toLowerCase(), p.tokenB.toLowerCase()].includes(
                b.toLowerCase(),
              ),
          );
          values = [pool?.pool ?? "0x" + "00".repeat(20)];
        } else if (call.name === "slot0") {
          const pool = config.marketSwap.pools.find(
            (p) => p.pool.toLowerCase() === params[0].to.toLowerCase(),
          )!;
          const [first, second] = [
            pool.tokenA.toLowerCase(),
            pool.tokenB.toLowerCase(),
          ].sort();
          values = [price(first, second), 0, 0, 1, 1, 0, true];
        } else {
          const input = call.args[0];
          const a = token(input.tokenIn),
            b = token(input.tokenOut);
          if (call.name === "quoteExactOutputSingle") {
            const inputAmount =
              (BigInt(input.amount.toString()) *
                prices[b.symbol] *
                10n ** BigInt(a.decimals) *
                10000n *
                1000000n) /
                (prices[a.symbol] *
                  10n ** BigInt(b.decimals) *
                  9975n *
                  (1000000n - input.fee)) +
              1n;
            values = [inputAmount, 1n << 96n, 0, 100000];
            result = abi.encodeFunctionResult(call.name, values);
            return route.fulfill({ json: { jsonrpc: "2.0", id, result } });
          }
          const gross =
            (BigInt(input.amountIn.toString()) *
              prices[a.symbol] *
              10n ** BigInt(b.decimals)) /
            (prices[b.symbol] * 10n ** BigInt(a.decimals));
          const output =
            (((gross * (1_000_000n - input.fee)) / 1_000_000n) * 9975n) /
            10000n;
          const [first, second] = [
            a.address.toLowerCase(),
            b.address.toLowerCase(),
          ].sort();
          values = [output, price(first, second), 1, 100000];
        }
        result = abi.encodeFunctionResult(call.name, values);
      } else throw new Error(`Unexpected public quote RPC: ${method}`);
      return route.fulfill({ json: { jsonrpc: "2.0", id, result } });
    });
  }
}
