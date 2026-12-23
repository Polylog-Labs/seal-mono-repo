import { readStakingRate, type StakingRate } from "../src/steth-apr.js";
import { readNetworkGas } from "./network-gas.js";
import type { PublicGas } from "../src/public-gas.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  MARKET_ASSETS,
  PRICE_FRESH_AGE,
  PRICE_IDS,
  mergeMarketQuotes,
  parseMarketQuotes,
  type UsdPrices,
} from "../src/market-data.js";
import { readPublicRates, type PublicRate } from "../src/public-rates.js";
import type { Config } from "../src/types.js";
import preview from "../public/preview-config.json" with { type: "json" };

import basePreview from "../public/preview-base-config.json" with { type: "json" };

const rateConfigs: Record<number, Config> = {
  1: preview as Config,
  8453: basePreview as Config,
};

type MarketData = {
  staking?: StakingRate;
  gas?: PublicGas;
  quotes?: UsdPrices;
  rates?: PublicRate[];
};
type MarketKind = "prices" | "rates" | "gas" | "staking";
type Entry = {
  data?: MarketData;
  expires: number;
  savedAt: number;
  pending?: Promise<MarketData>;
};
const cache = new Map<string, Entry>();
const HOUR = 3_600_000;
const rpcUrls = (config: Config) => [
  ...new Set(
    [
      config.chainId === 1
        ? process.env.SEAL_MARKET_RPC_URL
        : process.env.SEAL_BASE_MARKET_RPC_URL,
      config.chainId === 8453 ? "https://base-rpc.publicnode.com" : undefined,
      config.rpcUrl,
      config.chainId === 1
        ? "https://eth.drpc.org"
        : "https://mainnet.base.org",
    ].filter((url): url is string => Boolean(url)),
  ),
];
async function json(url: string, coinGecko = false) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(3500),
    headers:
      coinGecko && process.env.COINGECKO_DEMO_API_KEY
        ? { "x-cg-demo-api-key": process.env.COINGECKO_DEMO_API_KEY }
        : {},
  });
  if (!response.ok)
    throw new Error(`Market provider unavailable (${response.status})`);
  return response.json();
}
export async function readPrices(): Promise<MarketData> {
  let quotes: UsdPrices = {};
  try {
    const body = await json(
      `https://coins.llama.fi/prices/current/${MARKET_ASSETS.map((asset) => asset.llamaId).join(",")}`,
    );
    const normalized: UsdPrices = {};
    for (const asset of MARKET_ASSETS) {
      const coin = body?.coins?.[asset.llamaId];
      if (
        typeof coin?.confidence === "number" &&
        Number.isFinite(coin.confidence) &&
        coin.confidence >= 0.9
      )
        normalized[asset.symbol] = {
          usd: coin.price,
          updatedAt: coin.timestamp * 1000,
          source: "defillama",
        };
    }
    quotes = parseMarketQuotes(normalized);
  } catch {
    /* Try the second source; neither source's response is trusted. */
  }
  if (
    Object.keys(parseMarketQuotes(quotes, Date.now(), PRICE_FRESH_AGE)).length <
    MARKET_ASSETS.length
  ) {
    try {
      const body = await json(
        `https://api.coingecko.com/api/v3/simple/price?ids=${Object.values(PRICE_IDS).join(",")}&vs_currencies=usd&include_last_updated_at=true`,
        true,
      );
      const normalized: UsdPrices = {};
      for (const asset of MARKET_ASSETS) {
        const coin = body?.[asset.priceId];
        if (coin)
          normalized[asset.symbol] = {
            usd: coin.usd,
            updatedAt: coin.last_updated_at * 1000,
            source: "coingecko",
          };
      }
      quotes = mergeMarketQuotes(quotes, parseMarketQuotes(normalized));
    } catch {
      /* Retain valid primary quotes even if the fallback is down. */
    }
  }
  if (!Object.keys(quotes).length) throw new Error("Prices unavailable");
  return { quotes };
}
export async function readRates(chainId = 1): Promise<MarketData> {
  const config = rateConfigs[chainId];
  if (!config) throw new Error("Unsupported rate network");
  const rates = new Map<string, PublicRate>();
  for (const rpcUrl of rpcUrls(config)) {
    try {
      const result = await readPublicRates(
        { ...config, rpcUrl },
        AbortSignal.timeout(3500),
      );
      for (const rate of result)
        if (!rates.has(rate.symbol)) rates.set(rate.symbol, rate);
      if (rates.size === config.tokens.length) break;
    } catch {
      /* Fail over read-only requests to another RPC. */
    }
  }
  if (!rates.size) throw new Error("Rates unavailable");
  return { rates: [...rates.values()] };
}
async function readStaking(): Promise<MarketData> {
  for (const url of rpcUrls(rateConfigs[1])) {
    try {
      return { staking: await readStakingRate(url, AbortSignal.timeout(4500)) };
    } catch {
      // Try the next Ethereum endpoint. Never invent a staking rate.
    }
  }
  throw new Error("Ethereum staking rate unavailable");
}
export async function readGas(chainId: number): Promise<MarketData> {
  const config = rateConfigs[chainId];
  if (!config) throw new Error("Unsupported fee network");
  for (const url of rpcUrls(config)) {
    try {
      return {
        gas: await readNetworkGas(url, chainId, AbortSignal.timeout(4500)),
      };
    } catch {
      /* Public read-only failover. Never substitute a fixed gas price. */
    }
  }
  throw new Error("Network gas unavailable");
}
export async function cachedMarket(
  kind: MarketKind,
  chainId = 1,
): Promise<MarketData> {
  const key = kind === "rates" || kind === "gas" ? `${kind}:${chainId}` : kind;
  let entry = cache.get(key);
  if (!entry) {
    entry = { expires: 0, savedAt: 0 };
    cache.set(key, entry);
  }
  const current = entry;
  if (current.pending) return current.pending;
  const maxSavedAge = kind === "gas" ? 300_000 : HOUR;
  if (Date.now() < current.expires) {
    if (current.data && Date.now() - current.savedAt < maxSavedAge)
      return current.data;
    throw new Error("Market data is cooling down");
  }
  current.pending = (async () => {
    try {
      const data = await (kind === "prices"
        ? readPrices()
        : kind === "rates"
          ? readRates(chainId)
          : kind === "staking"
            ? readStaking()
            : readGas(chainId));
      if (data.quotes)
        data.quotes = parseMarketQuotes(
          mergeMarketQuotes(current.data?.quotes || {}, data.quotes),
        );
      if (data.rates)
        data.rates = [
          ...new Map(
            [...(current.data?.rates || []), ...data.rates]
              .filter((rate) => Date.now() - rate.fetchedAt < HOUR)
              .map((rate) => [rate.symbol, rate]),
          ).values(),
        ];
      current.data = data;
      current.savedAt = Date.now();
      current.expires = Date.now() + (kind === "staking" ? HOUR : 60_000);
      return data;
    } catch (error) {
      current.expires = Date.now() + 60_000;
      if (current.data && Date.now() - current.savedAt < maxSavedAge)
        return current.data;
      throw error;
    } finally {
      current.pending = undefined;
    }
  })();
  return current.pending;
}
export default async function marketHandler(
  request: IncomingMessage,
  response: ServerResponse,
) {
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cache-Control", "no-store");
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.statusCode = 405;
    response.setHeader("Allow", "GET, HEAD");
    response.end(JSON.stringify({ error: "Method not allowed" }));
    return;
  }
  const url = new URL(request.url || "/", "https://sealpool.invalid");
  const kind = url.searchParams.get("kind");
  const chainId = url.searchParams.get("chainId");
  // Fixed public market queries only. Never forward user URLs, wallets,
  // holdings, balances, arbitrary dates, or arbitrary contract addresses.
  if (
    !["prices", "rates", "gas", "staking"].includes(kind || "") ||
    (chainId !== null &&
      (!["rates", "gas"].includes(kind || "") ||
        !["1", "8453"].includes(chainId))) ||
    url.searchParams.getAll("chainId").length > 1 ||
    [...url.searchParams.keys()].some(
      (key) => !["kind", "chainId"].includes(key),
    ) ||
    url.searchParams.getAll("kind").length !== 1
  ) {
    response.statusCode = 400;
    response.end(JSON.stringify({ error: "Invalid market query" }));
    return;
  }
  try {
    const data = await cachedMarket(
      kind as MarketKind,
      chainId === null ? 1 : Number(chainId),
    );
    response.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
    response.setHeader(
      "Vercel-CDN-Cache-Control",
      "public, s-maxage=60, stale-while-revalidate=300",
    );
    response.end(request.method === "HEAD" ? undefined : JSON.stringify(data));
  } catch {
    response.statusCode = 503;
    response.setHeader("Retry-After", "60");
    response.end(
      JSON.stringify({
        error:
          "Market data is temporarily unavailable. Saved estimates may still be available.",
      }),
    );
  }
}
