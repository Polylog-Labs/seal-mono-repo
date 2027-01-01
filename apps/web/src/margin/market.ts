import {
  Contract,
  Interface,
  ZeroAddress,
  decodeBytes32String,
  getAddress,
  type Provider,
} from "ethers";
import {
  ethUsdc,
  isMarginSymbol,
  marginDecimals,
  type MarginNetwork,
} from "../../../shared/margin-markets.ts";
import type {
  MarginMarket,
  Reserve,
  MarketPool,
  PricePoint,
  EfficiencyMode,
} from "./quotes.ts";

const reserveAbi = new Interface([
  "function getReserveData(address) view returns(uint256,uint128,uint128,uint128,uint128,uint128,uint40,uint16,address,address,address,address,uint128,uint128,uint128)",
  "function getAssetPrice(address) view returns(uint256)",
  "function symbol() view returns(string)",
  "function balanceOf(address) view returns(uint256)",
]);
const v3Abi = new Interface([
  "function getPool(address,address,uint24) view returns(address)",
  "function liquidity() view returns(uint128)",
  "function slot0() view returns(uint160,int24,uint16,uint16,uint16,uint8,bool)",
  "function observations(uint256) view returns(uint32,int56,uint160,bool)",
  "function observe(uint32[]) view returns(int56[],uint160[])",
]);
const core = ["WETH", "USDC", "wstETH"] as const;

async function batch(
  rpc: Provider,
  blockTag: number,
  calls: [string, string][],
) {
  const mc = new Contract(
    "0xcA11bde05977b3631167028862bE2a173976CA11",
    [
      "function aggregate3((address target,bool allowFailure,bytes callData)[]) payable returns ((bool success,bytes returnData)[])",
    ],
    rpc,
  );
  const rows: [boolean, string][] = await mc.aggregate3.staticCall(
    calls.map(([address, data]) => [address, true, data]),
    { blockTag },
  );
  if (rows.length !== calls.length) throw new Error("Incomplete reserve data.");
  return rows.map(([success, data]) =>
    success && data !== "0x" ? data : undefined,
  );
}

export async function walletBalances(
  rpc: Provider,
  blockTag: number,
  market: MarginMarket,
  owner: string,
) {
  const entries = Object.entries(market.reserves).filter(
    ([, r]) => r.active && !r.frozen,
  );
  const call = reserveAbi.encodeFunctionData("balanceOf", [owner]);
  const data = await batch(
    rpc,
    blockTag,
    entries.map(([, r]) => [r.address, call]),
  );
  return entries.flatMap(([symbol], i) =>
    data[i]?.length === 66 ? [{ symbol, balance: BigInt(data[i]!) }] : [],
  );
}

function decodeSymbol(data: string) {
  const symbol: string =
    data.length === 66
      ? decodeBytes32String(data)
      : reserveAbi.decodeFunctionResult("symbol", data)[0];
  // Align Aave's spelling with the standard SEAL position.
  return symbol === "XAUt" ? "XAUT" : symbol;
}

/** Address and decimals come from the Aave market, including reserves
 * which have no SEAL listing. One delisted token cannot break other pairs. */
async function reservesAt(
  rpc: Provider,
  network: MarginNetwork,
  oracle: string,
  block: number,
  addresses: string[],
) {
  const reserves: Record<string, Reserve> = Object.create(null);
  const symbolCall = reserveAbi.encodeFunctionData("symbol");
  // Keep the per-call limit, but let independent pages at this block share
  // one RPC round trip. Decode in reserve order, including duplicate symbols.
  const pages = [];
  for (let offset = 0; offset < addresses.length; offset += 16) {
    const part = addresses.slice(offset, offset + 16);
    pages.push(
      batch(
        rpc,
        block,
        part.flatMap((a): [string, string][] => [
          [a, symbolCall],
          [network.aave, reserveAbi.encodeFunctionData("getReserveData", [a])],
          [oracle, reserveAbi.encodeFunctionData("getAssetPrice", [a])],
        ]),
      ),
    );
  }
  const rows = (await Promise.all(pages)).flat();
  addresses.forEach((address, i) => {
    const [name, record, oraclePrice] = rows.slice(i * 3, i * 3 + 3);
    if (!name || !record || oraclePrice?.length !== 66) return;
    let symbol: string;
    try {
      symbol = decodeSymbol(name);
    } catch {
      return;
    }
    if (!isMarginSymbol(symbol) || reserves[symbol]) return;
    const data = reserveAbi.decodeFunctionResult("getReserveData", record);
    const bits: bigint = data[0];
    const flag = (index: bigint) => Boolean(bits & (1n << index));
    const decimals = Number((bits >> 48n) & 255n);
    const price = BigInt(oraclePrice);
    if (decimals > 36 || !price || data[8] === ZeroAddress) return;
    reserves[symbol] = {
      address: getAddress(address),
      decimals,
      price,
      id: Number(data[7]),
      isolated: ((bits >> 212n) & ((1n << 40n) - 1n)) > 0n,
      isolationBorrow: flag(61n),
      ltv: bits & 65535n,
      threshold: (bits >> 16n) & 65535n,
      active: flag(56n) && !flag(60n),
      frozen: flag(57n),
      borrow: flag(58n) && data[10] !== ZeroAddress,
      flash: flag(63n),
      supplyRate: data[2],
      borrowRate: data[4],
      aToken: data[8],
    };
  });
  for (const symbol of core) {
    const reserve = reserves[symbol];
    if (
      reserve?.address !== getAddress(network[symbol]) ||
      reserve.decimals !== marginDecimals(symbol)
    )
      throw new Error("Aave market prices are unavailable.");
  }
  return reserves;
}

async function directPools(
  rpc: Provider,
  network: MarginNetwork,
  block: number,
  a: string,
  b: string,
) {
  const fees = [100, 500, 3000, 10000];
  const addresses = await batch(
    rpc,
    block,
    fees.map((fee) => [
      network.factory,
      v3Abi.encodeFunctionData("getPool", [a, b, fee]),
    ]),
  );
  const pools = addresses.flatMap((row, i) => {
    if (!row) return [];
    const [address] = v3Abi.decodeFunctionResult("getPool", row);
    return address === ZeroAddress
      ? []
      : [{ address: String(address), fee: fees[i] }];
  });
  if (!pools.length) return [];
  const data = await batch(
    rpc,
    block,
    pools.map((p) => [p.address, v3Abi.encodeFunctionData("liquidity")]),
  );
  return pools
    .map((p, i) => ({ ...p, liquidity: BigInt(data[i] ?? 0) }))
    .filter((p) => p.liquidity > 0n)
    .sort((a, b) =>
      a.liquidity > b.liquidity ? -1 : a.liquidity < b.liquidity ? 1 : 0,
    );
}

/** observe(0) can extrapolate from an old tick even on an inactive pool.
 * End at the last recorded observation, and only show recent, complete intervals.
 * The 168-interval bound keeps observe within public RPC execution budgets. */
export function observationOffsets(
  now: number,
  oldest: number,
  newest: number,
  seconds: number,
  maxIntervals = 168,
) {
  const age = now - newest;
  if (age < 0 || age > 3 * seconds || seconds <= 0) return [];
  const start = Math.max(now - 7 * 86400, oldest);
  const count = Math.min(maxIntervals, Math.floor((newest - start) / seconds));
  return count < 2
    ? []
    : Array.from({ length: count + 1 }, (_, i) => age + (count - i) * seconds);
}

async function poolHistory(
  rpc: Provider,
  blockTag: number,
  now: number,
  pool: MarketPool,
  base: Reserve,
  quote: Reserve,
  seconds: number,
  maxIntervals?: number,
): Promise<PricePoint[]> {
  const contract = new Contract(pool.address, v3Abi, rpc);
  const at = { blockTag };
  const [, , index, size] = await contract.slot0(at);
  if (size < 2n) return [];
  const [latest, next] = await Promise.all([
    contract.observations(index, at),
    contract.observations((index + 1n) % size, at),
  ]);
  const oldest = next[3] ? next : await contract.observations(0, at);
  if (!oldest[3] || !latest[3]) return [];
  const offsets = observationOffsets(
    now,
    Number(oldest[0]),
    Number(latest[0]),
    seconds,
    maxIntervals,
  );
  if (!offsets.length) return [];
  const [ticks]: [bigint[]] = await contract.observe(offsets, at);
  const sign = BigInt(base.address) < BigInt(quote.address) ? 1 : -1;
  const scale = 10 ** (base.decimals - quote.decimals);
  return offsets.slice(1).map((offset, i) => ({
    time: now - offset,
    close:
      scale * 1.0001 ** ((sign * Number(ticks[i + 1] - ticks[i])) / seconds),
  }));
}

export async function readMarket(
  rpc: Provider,
  network: MarginNetwork,
  blockTag: number,
  subset?: readonly string[],
): Promise<MarginMarket> {
  const at = { blockTag };
  const aave = new Contract(
    network.aave,
    [
      "function ADDRESSES_PROVIDER() view returns(address)",
      "function FLASHLOAN_PREMIUM_TOTAL() view returns(uint128)",
      "function getReservesList() view returns(address[])",
    ],
    rpc,
  );
  const quoter = new Contract(
    network.quoter,
    [
      "function quoteExactOutputSingle((address tokenIn,address tokenOut,uint256 amount,uint24 fee,uint160 sqrtPriceLimitX96)) returns(uint256,uint160,uint32,uint256)",
    ],
    rpc,
  );
  const addressProvider = aave.ADDRESSES_PROVIDER(at);
  async function oracleAddress() {
    const provider = new Contract(
      await addressProvider,
      ["function getPriceOracle() view returns(address)"],
      rpc,
    );
    return provider.getPriceOracle(at);
  }
  async function efficiencyModes(): Promise<EfficiencyMode[]> {
    const data = new Contract(
      network.dataProvider,
      [
        "function getEModes(address) view returns((uint8 id,(uint16 ltv,uint16 threshold,uint16 bonus,uint128 collateral,bool isolated,string label,uint128 borrowable,uint128 ltvzero) category)[])",
      ],
      rpc,
    );
    const rows: {
      id: bigint;
      category: Omit<EfficiencyMode, "id"> & { ltvzero: bigint };
    }[] = await data.getEModes(await addressProvider, at);
    const modes: EfficiencyMode[] = [];
    for (const { id, category } of rows) {
      const { ltv, threshold, collateral, borrowable, ltvzero } = category;
      if (id > 0n && ltv > 0n && ltv <= threshold && threshold <= 10000n)
        modes.push({
          id: Number(id),
          ltv,
          threshold,
          collateral: collateral & ~ltvzero,
          borrowable,
        });
    }
    return modes;
  }
  const [block, premium, oracle, addresses, modes] = await Promise.all([
    rpc.getBlock(blockTag),
    aave.FLASHLOAN_PREMIUM_TOTAL(at),
    oracleAddress(),
    subset ?? aave.getReservesList(at),
    // Without eMode data only offer standard terms. Exits remain available.
    efficiencyModes().catch(() => []),
  ]);
  if (!block || premium > 10000n)
    throw new Error("Aave market prices are unavailable.");
  const reserves = await reservesAt(rpc, network, oracle, blockTag, [
    ...addresses,
  ]);
  const cache = new Map<string, Promise<MarketPool[]>>();
  function pools(first: string, second: string) {
    const [a, b] = [reserves[first].address, reserves[second].address].sort();
    const key = a + b;
    const found = cache.get(key);
    if (found) return found;
    const request = directPools(rpc, network, blockTag, a, b).catch((error) => {
      cache.delete(key);
      throw error;
    });
    cache.set(key, request);
    return request;
  }
  const time = block.timestamp;
  return {
    network,
    reserves,
    modes,
    time,
    premium,
    instrument: ethUsdc,
    pools,
    async history(first, second, seconds) {
      const candidates = await pools(first, second);
      for (const pool of candidates) {
        try {
          const data = await poolHistory(
            rpc,
            blockTag,
            time,
            pool,
            reserves[first],
            reserves[second],
            seconds,
            // A fork with a fixture subset reads each cold storage slot
            // over the network. Keep its chart from blocking transactions.
            subset ? 3 : undefined,
          );
          if (data.length >= 2) return data;
        } catch {
          /* Try a different observation buffer. */
        }
      }
      return [];
    },
    async tiers(a, b) {
      return (await pools(a, b)).map((p) => p.fee);
    },
    async cost(input, output, amount, fee) {
      const [cost] = await quoter.quoteExactOutputSingle.staticCall(
        [reserves[input].address, reserves[output].address, amount, fee, 0],
        { ...at, gasLimit: 1_500_000n },
      );
      return cost;
    },
    async stake(amount) {
      if (!network.stake)
        throw new Error("Direct staking is unavailable on this network.");
      return new Contract(
        network.wstETH,
        ["function getWstETHByStETH(uint256) view returns(uint256)"],
        rpc,
      ).getWstETHByStETH(amount, at);
    },
    async liquid(c, d, fee) {
      return (await pools(c, d)).some((p) => p.fee === fee);
    },
  };
}
