import { candleOrigin } from "../../../shared/margin-markets.ts";
import type { MarginMarket, PricePoint } from "./quotes.ts";

export interface Candle extends PricePoint {
  open: number;
  high: number;
  low: number;
  volume: number;
}
export type ChartData =
  | { source: "GeckoTerminal"; points: Candle[] }
  | { source: "Uniswap v3 · TWAP"; points: PricePoint[] };
export const intervals = [5, 15, 60, 240] as const;
export type Interval = (typeof intervals)[number];

const week = 7 * 86400;
const cache = new Map<
  string,
  { expires: number; request: Promise<Candle[]> }
>();

/** No inversion guesses. The API's token parameter orients both the data
 * and the metadata. Ignore unrelated pools, stale series and invalid bars. */
export function parseCandles(
  body: unknown,
  base: string,
  quote: string,
  minutes: Interval,
  now = Date.now() / 1000,
  before = now,
) {
  const { meta, data } = (body ?? {}) as {
    meta?: { base?: { address?: string }; quote?: { address?: string } };
    data?: { attributes?: { ohlcv_list?: unknown[][] } };
  };
  const rows = data?.attributes?.ohlcv_list;
  if (
    typeof meta?.base?.address !== "string" ||
    typeof meta.quote?.address !== "string" ||
    meta.base.address.toLowerCase() !== base.toLowerCase() ||
    meta.quote.address.toLowerCase() !== quote.toLowerCase() ||
    !Array.isArray(rows) ||
    rows.length > 1000
  )
    return [];
  const byTime = new Map<number, Candle>();
  const interval = minutes * 60;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 6 || !row.every(Number.isFinite))
      continue;
    const [time, open, high, low, close, volume] = row as number[];
    if (
      !Number.isSafeInteger(time) ||
      time > before ||
      time < now - week ||
      time % interval ||
      low <= 0 ||
      high < Math.max(open, close) ||
      low > Math.min(open, close) ||
      volume < 0
    )
      continue;
    byTime.set(time, { time, open, high, low, close, volume });
  }
  const bars = [...byTime.values()].sort((a, b) => a.time - b.time);
  return bars.length >= 2 &&
    before - bars[bars.length - 1].time <= 2 * interval + 120
    ? bars
    : [];
}

async function candles(
  market: MarginMarket,
  base: string,
  quote: string,
  minutes: Interval,
) {
  const pools = await market.pools?.(base, quote);
  if (!pools?.length) return [];
  const a = market.reserves[base].address.toLowerCase();
  const b = market.reserves[quote].address.toLowerCase();
  // Prefer the heavily traded 5 bp WETH/USDC pool over high-fee tiers.
  const pool =
    ([base, quote].includes("WETH") && [base, quote].includes("USDC")
      ? pools.find((p) => p.fee === 500)
      : undefined) ?? pools[0];
  if (![a, b, pool.address].every((addr) => /^0x[\da-f]{40}$/i.test(addr)))
    return [];
  const network = market.network.stake ? "eth" : "base";
  const frame = minutes >= 60 ? "hour" : "minute";
  const aggregate = minutes >= 60 ? minutes / 60 : minutes;
  const limit = Math.min(1000, week / (minutes * 60));
  const url =
    candleOrigin +
    "/api/v2/networks/" +
    network +
    "/pools/" +
    pool.address.toLowerCase() +
    "/ohlcv/" +
    frame +
    "?aggregate=" +
    aggregate +
    "&limit=" +
    limit +
    "&currency=token&token=" +
    a;
  const now = Date.now();
  for (const [key, value] of cache) if (value.expires <= now) cache.delete(key);
  const saved = cache.get(url);
  if (saved) return saved.request;
  const request = (async () => {
    // Only the 5-minute series needs more than the 1,000-bar page limit.
    // Bound the whole request and keep recent data if an older page fails.
    const signal = AbortSignal.timeout(6500);
    const points: Candle[] = [];
    const count = week / (minutes * 60);
    const timestamp = Math.floor(now / 1000);
    let before = timestamp;
    for (let page = 0; page < Math.ceil(count / limit); page++) {
      const endpoint = page ? url + "&before_timestamp=" + before : url;
      try {
        const response = await fetch(endpoint, {
          signal,
          credentials: "omit",
          referrerPolicy: "no-referrer",
          redirect: "error",
        });
        if (!response.ok) break;
        const bars = parseCandles(
          await response.json(),
          a,
          b,
          minutes,
          timestamp,
          before,
        );
        points.unshift(...bars);
        if (bars.length < limit || points.length >= count) break;
        before = bars[0].time - 1;
      } catch {
        break;
      }
    }
    return points.slice(-count);
  })();
  cache.set(url, { expires: now + 60_000, request });
  return request;
}

export async function priceHistory(
  market: MarginMarket,
  base: string,
  quote: string,
  minutes: Interval,
  useCandles: boolean,
): Promise<ChartData> {
  if (useCandles) {
    const points = await candles(market, base, quote, minutes).catch(() => []);
    if (points.length) return { source: "GeckoTerminal", points };
  }
  const points =
    (await market.history?.(base, quote, minutes * 60).catch(() => [])) ?? [];
  return { source: "Uniswap v3 · TWAP", points };
}
