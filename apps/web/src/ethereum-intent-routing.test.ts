import { Interface, dataLength, toBeHex } from "ethers";
import { describe, expect, it } from "vitest";
import policy from "../../../config/intent-routing.ethereum.json" with { type: "json" };
import { ethereumQuote, type RouteRpc } from "./ethereum-intent-routing";

const abi = new Interface([
  "function aggregate3((address target,bool allowFailure,bytes callData)[]) payable returns ((bool success,bytes returnData)[])",
  "function quoteExactInput(bytes,uint256)",
]);
const [weth, sell, buy] = policy.via;
const hash = toBeHex(20, 32);

// Use two convex price impact curves. All Curve code differs from the pins,
// and unsupported tiers revert individually inside the same batch.
function market(via = false) {
  const calls: { method: string; block: unknown; target?: string }[] = [];
  const rpc: RouteRpc = {
    async send(method, params) {
      if (method === "eth_getBlockByNumber") return { hash };
      const [arg, block] = params as [string | { data: string }, unknown];
      if (method === "eth_getCode") {
        calls.push({ method, block });
        return "0x00";
      }
      if (typeof arg === "string") throw Error("Missing calldata");
      const [batch] = abi.decodeFunctionData("aggregate3", arg.data);
      const result = Array.from(
        batch as { target: string; callData: string }[],
        ({ target, callData }) => {
          calls.push({ method, block, target });
          const [path, amount] = abi.decodeFunctionData(
            "quoteExactInput",
            callData,
          ) as unknown as [string, bigint];
          const fee = Number("0x" + path.slice(42, 48));
          const direct = dataLength(path) === 43;
          const toHub = path.endsWith(weth.slice(2).toLowerCase());
          if (
            via &&
            fee === 500 &&
            (toHub || (!direct && path.includes(weth.slice(2).toLowerCase())))
          )
            return [true, toBeHex(amount * 2000n, 32)];
          if (!direct || toHub || (fee !== 100 && fee !== 500))
            return [false, "0x"];
          const out = amount * (1000n - (fee === 100 ? amount : 4n * amount));
          return [true, toBeHex(out, 32)];
        },
      );
      return abi.encodeFunctionResult("aggregate3", [result]);
    },
  };
  return { rpc, calls };
}

describe("Ethereum market previews", () => {
  it("requotes uneven splits with the exact remainder and skips unpinned pools", async () => {
    const { rpc, calls } = market();
    const quote = await ethereumQuote(rpc, sell, buy, 101n, () => 0n);
    expect(quote?.first.input).toBe(20n);
    expect(quote?.second?.input).toBe(81n);
    expect(quote?.amountOut).toBe(20n * 920n + 81n * 919n);
    expect(calls.some((c) => c.method === "eth_getCode")).toBe(true);
    expect(
      calls.every(
        (c) => c.method === "eth_getCode" || c.target === policy.quoter,
      ),
    ).toBe(true);
    for (const call of calls) expect(call.block).toEqual({ blockHash: hash });
  });

  it("skips the split when another swap costs more than the improvement", async () => {
    const { rpc } = market();
    const quote = await ethereumQuote(
      rpc,
      sell,
      buy,
      101n,
      (g) => g - BigInt(policy.baseGas + policy.v3Gas),
    );
    expect(quote?.first.path).toEqual({ fee: 100 });
    expect(quote?.second).toBeUndefined();
    expect(quote?.amountOut).toBe(101n * 899n);
  });

  it("prices both hops together and never combines paths sharing a pool", async () => {
    const { rpc } = market(true);
    const quote = await ethereumQuote(rpc, sell, buy, 101n, () => 0n);
    expect(quote?.first.path).toMatchObject({
      fee: 500,
      hub: weth.toLowerCase(),
    });
    expect(quote?.second).toBeUndefined();
    expect(quote?.amountOut).toBe(202000n);
  });

  it("drops quotes if the provider cannot pin a block", async () => {
    const rpc: RouteRpc = { send: async () => null };
    expect(await ethereumQuote(rpc, sell, buy, 1n, () => 0n)).toBeUndefined();
  });
});
