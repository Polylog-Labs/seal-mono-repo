/** Ethereum market previews. Mirrors runtime/solver/ethereum.rs. All calls
 * here are block-pinned reads. The wallet never signs a path or an approval. */
import {
  Interface,
  ZeroAddress,
  keccak256,
  solidityPacked,
  type JsonRpcProvider,
} from "ethers";
import policy from "../../../config/intent-routing.ethereum.json" with { type: "json" };
import { quoteBestOutput, type SwapQuoter } from "./position-swap-quote";

const multicall = "0xcA11bde05977b3631167028862bE2a173976CA11";
const abi = new Interface([
  "function aggregate3((address target,bool allowFailure,bytes callData)[]) payable returns ((bool success,bytes returnData)[])",
  "function quoteExactInput(bytes,uint256) returns (uint256,uint160[],uint32[],uint256)",
  "function get_dy(int128,int128,uint256) view returns(uint256)",
  "function get_dy(uint256,uint256,uint256) view returns(uint256)",
]);
type Path =
  | { fee: number; hub?: string; second?: number }
  | { pool: (typeof policy.curve)[number]; i: number; j: number };
interface Probe {
  path: Path;
  input: bigint;
  buy: string;
}
interface Leg extends Probe {
  out: bigint;
}
interface Candidate {
  first: Leg;
  second?: Leg;
  amountOut: bigint;
  gas: bigint;
  net: bigint;
}
export type RouteRpc = Pick<JsonRpcProvider, "send">;

function request(sell: string, { path, buy, input }: Probe) {
  if ("pool" in path) {
    const signature = path.pool.stable
      ? "get_dy(int128,int128,uint256)"
      : "get_dy(uint256,uint256,uint256)";
    return [
      path.pool.address,
      true,
      abi.encodeFunctionData(signature, [path.i, path.j, input]),
    ];
  }
  const packed = path.hub
    ? solidityPacked(
        ["address", "uint24", "address", "uint24", "address"],
        [sell, path.fee, path.hub, path.second, buy],
      )
    : solidityPacked(["address", "uint24", "address"], [sell, path.fee, buy]);
  return [
    policy.quoter,
    true,
    abi.encodeFunctionData("quoteExactInput", [packed, input]),
  ];
}

function independent(a: Path, b: Path) {
  if ("pool" in a) return !("pool" in b) || a.pool !== b.pool;
  if ("pool" in b || a.hub !== b.hub) return true;
  return a.fee !== b.fee && (!a.hub || a.second !== b.second);
}

function gas(path: Path) {
  if ("pool" in path)
    return path.pool.stable ? policy.stableGas : policy.cryptoGas;
  return policy.v3Gas + (path.hub ? policy.hopGas : 0);
}

export async function ethereumQuote(
  rpc: RouteRpc,
  sellToken: string,
  buyToken: string,
  amount: bigint,
  cost: (gas: bigint) => bigint,
): Promise<Candidate | undefined> {
  const sell = sellToken.toLowerCase(),
    buy = buyToken.toLowerCase();
  if (
    amount <= 0n ||
    sell === buy ||
    sell === ZeroAddress ||
    buy === ZeroAddress
  )
    return;
  const header = await rpc.send("eth_getBlockByNumber", ["latest", false]);
  if (!header?.hash) return;
  const block = { blockHash: header.hash };
  const curves = await Promise.all(
    policy.curve.map(async (pool): Promise<Path | undefined> => {
      const coins = pool.coins.map((token) => token.toLowerCase());
      const i = coins.indexOf(sell),
        j = coins.indexOf(buy);
      if (i < 0 || j < 0) return;
      try {
        const code = await rpc.send("eth_getCode", [pool.address, block]);
        if (keccak256(code) === pool.codeHash) return { pool, i, j };
      } catch {
        /* A missing pool leaves the other venues available. */
      }
    }),
  );
  const paths: Path[] = [
    ...policy.fees.map((fee) => ({ fee })),
    ...curves.filter((p): p is Path => !!p),
  ];
  const hubs = policy.via
    .map((token) => token.toLowerCase())
    .filter((h) => h !== sell && h !== buy);
  const half = amount / 2n;
  const sizes =
    half === 0n ? [amount] : [...new Set([amount, half, amount - half])];

  async function price(probes: Probe[]): Promise<Leg[]> {
    const batches: Promise<Leg[]>[] = [];
    for (let i = 0; i < probes.length; i += 16) {
      const batch = probes.slice(i, i + 16);
      const data = abi.encodeFunctionData("aggregate3", [
        batch.map((p) => request(sell, p)),
      ]);
      batches.push(
        rpc
          .send("eth_call", [{ to: multicall, data }, block])
          .then((reply: string) => {
            const [answers] = abi.decodeFunctionResult("aggregate3", reply);
            if (answers.length !== batch.length) return [];
            return batch.flatMap((probe, index) => {
              const { success, returnData } = answers[index];
              if (!success || returnData.length < 66) return [];
              const out = BigInt(returnData.slice(0, 66));
              return out > 0n && out < 1n << 128n ? [{ ...probe, out }] : [];
            });
          })
          .catch(() => []),
      );
    }
    return (await Promise.all(batches)).flat();
  }

  const probes: Probe[] = [];
  for (const input of sizes)
    for (const path of paths) {
      probes.push({ path, input, buy });
      if ("fee" in path)
        for (const hub of hubs) probes.push({ path, input, buy: hub });
    }
  const priced = await price(probes);
  const via: Probe[] = [];
  for (const input of sizes)
    for (const hub of hubs) {
      let first: Leg | undefined;
      for (const leg of priced)
        if (
          leg.buy === hub &&
          leg.input === input &&
          (!first || leg.out > first.out)
        )
          first = leg;
      if (first && "fee" in first.path)
        for (const second of policy.fees)
          via.push({ path: { fee: first.path.fee, hub, second }, input, buy });
    }
  const legs = [...priced.filter((l) => l.buy === buy), ...(await price(via))];
  let best: Candidate | undefined, split: Candidate | undefined;
  function better(a: Candidate, b?: Candidate) {
    return (
      !b ||
      a.net > b.net ||
      (a.net === b.net &&
        (a.gas < b.gas || (a.gas === b.gas && a.amountOut > b.amountOut)))
    );
  }
  function consider(first: Leg, second?: Leg) {
    const amountOut = first.out + (second?.out ?? 0n);
    const units = BigInt(
      policy.baseGas + gas(first.path) + (second ? gas(second.path) : 0),
    );
    const expense = cost(units);
    const route = {
      first,
      second,
      amountOut,
      gas: units,
      net: amountOut > expense ? amountOut - expense : 0n,
    };
    if (better(route, best)) best = route;
    if (second && better(route, split)) split = route;
  }
  for (const l of legs) if (l.input === amount) consider(l);
  for (const a of legs)
    if (a.input === half)
      for (const b of legs)
        if (b.input === amount - half && independent(a.path, b.path))
          consider(a, b);
  // Requote the leading disjoint pair at each exact allocation. Never scale
  // full-size outputs linearly or assume liquidity in a shared pool twice.
  if (split?.second && amount >= 10n) {
    const { first, second } = split;
    const grid = [1, 2, 3, 4, 6, 7, 8, 9].flatMap((i) => {
      const n = (amount * BigInt(i)) / 10n;
      return [
        { path: first.path, input: n, buy },
        { path: second.path, input: amount - n, buy },
      ];
    });
    const refined = await price(grid);
    for (const a of refined.filter((l) => l.path === first.path)) {
      const b = refined.find(
        (l) => l.path === second.path && l.input === amount - a.input,
      );
      if (b) consider(a, b);
    }
  }
  return best;
}

export async function quoteIntent(
  rpc: JsonRpcProvider,
  quoter: SwapQuoter,
  sell: string,
  buy: string,
  amount: bigint,
  cost: (gas: bigint) => bigint | undefined,
): Promise<{ amountOut: bigint; gas?: bigint } | undefined> {
  if (
    quoter.address.toLowerCase() === policy.quoter.toLowerCase() &&
    quoter.wrappedNative?.toLowerCase() === policy.via[0].toLowerCase()
  ) {
    const route = await ethereumQuote(
      rpc,
      sell,
      buy,
      amount,
      (g) => cost(g) ?? 0n,
    ).catch(() => undefined);
    if (route) return route;
  }
  return quoteBestOutput(rpc, quoter, sell, buy, amount);
}
