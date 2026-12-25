import { useCallback, useEffect, useRef, useState } from "react";
import { Contract, ZeroAddress, isError, type Provider } from "ethers";
import { assets, nativeUsd } from "../../../config/relay-oracles.ethereum.json";
import base from "../../../config/relay-oracles.base.json";
import sepolia from "../../../seal-pool/packages/contracts/deployments/profiles/position-sepolia.json";
import { swapEstimateRpc } from "./rpc";
import type { Config, TokenSymbol } from "./types";
import {
  mergeMarketQuotes,
  oneReadAtATime,
  parseMarketQuotes,
  type UsdPrices,
} from "./market-data";

/** A Chainlink aggregator, with the staleness it may show before it is ignored. */
export interface Feed {
  address: string;
  decimals: number;
  maxAgeSeconds: number;
}
const FEED_ABI = [
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
];
const POOL_ABI = ["function ADDRESSES_PROVIDER() view returns (address)"];
const PROVIDER_ABI = ["function getPriceOracle() view returns (address)"];
const ORACLE_ABI = ["function getAssetPrice(address) view returns (uint256)"];
/** Aave's oracle reports USD with 8 decimals (BASE_CURRENCY_UNIT 1e8). */
const AAVE_BASE = 1e8;

/** Tether Gold tracks one troy ounce: Chainlink XAU / USD on Ethereum. Gold
 * does not trade at weekends, so the feed may be days old on a Monday. */
const XAU_USD: Feed = {
  address: "0x214eD9Da11D2fbe465a6fc601a91E62EbEc1a0D6",
  decimals: 8,
  maxAgeSeconds: 4 * 86400,
};

/** Feeds by token address from one of the relayer's oracle lists. */
function listedFeeds(
  native: Feed,
  listed: Record<string, { usd?: Feed | Feed[]; nativeWrapped?: boolean }>,
): Record<string, Feed[]> {
  const feeds: Record<string, Feed[]> = {};
  for (const [address, asset] of Object.entries(listed)) {
    const list = asset.nativeWrapped
      ? [native]
      : asset.usd
        ? [asset.usd].flat()
        : [];
    if (list.length) feeds[address.toLowerCase()] = list;
  }
  return feeds;
}

/** Ethereum feeds by token address (the relayer's own oracle list), each a
 * product of one or more feeds: WBTC is WBTC/BTC × BTC/USD. */
export function ethereumFeeds(): Record<string, Feed[]> {
  const feeds = listedFeeds(nativeUsd, assets);
  feeds["0x68749665ff8d2d112fa859aa293f07a622782f38"] = [XAU_USD];
  return feeds;
}

/** Base feeds by token address (the relayer's Base oracle list): wstETH is
 * wstETH/ETH × ETH/USD. */
export function baseFeeds(): Record<string, Feed[]> {
  return listedFeeds(base.nativeUsd, base.assets);
}

async function readFeed(provider: Provider, feed: Feed, now: number) {
  const [, answer, , updatedAt] = await new Contract(
    feed.address,
    FEED_ABI,
    provider,
  ).latestRoundData();
  const age = now / 1000 - Number(updatedAt);
  if (BigInt(answer) <= 0n || age > feed.maxAgeSeconds || age < -300)
    throw new Error("Stale or invalid price feed.");
  return Number(answer) / 10 ** feed.decimals;
}

async function aaveOracle(provider: Provider, aavePool: string) {
  const addresses = await new Contract(
    aavePool,
    POOL_ABI,
    provider,
  ).ADDRESSES_PROVIDER();
  return new Contract(
    await new Contract(addresses, PROVIDER_ABI, provider).getPriceOracle(),
    ORACLE_ABI,
    provider,
  );
}

/**
 * A read the chain itself refused (a revert, or no price at all): not a network failure. Ethers
 * reports every failed `eth_call` as CALL_EXCEPTION ("missing revert data"), an RPC's timeout or
 * rate limit included: only revert data, or a node that says the call reverted, is a refusal.
 * Otherwise a flaky RPC would leave an asset out of the total as if it had no price at all.
 */
export function refused(error: unknown) {
  const message = String((error as Error)?.message ?? "");
  if (/No Aave price/.test(message)) return true;
  if (isError(error, "CALL_EXCEPTION")) {
    const rpc = (
      error.info as
        | { error?: { code?: unknown; message?: unknown } }
        | undefined
    )?.error;
    return (
      (typeof error.data === "string" && error.data !== "0x") ||
      rpc?.code === 3 ||
      /revert/i.test(String(rpc?.message ?? ""))
    );
  }
  return /revert/i.test(message);
}

/**
 * USD prices from the chain only, through the user's RPC: Chainlink feeds on
 * Ethereum, otherwise the deployment's Aave oracle (Sepolia's mock markets
 * expose the same interface). A USD stablecoin with no on-chain price falls
 * back to $1. Nothing is sent to a price API. `unlisted` names the tokens the
 * chain has no price for at all (no feed, and the oracle refused), as opposed
 * to reads that failed on the way.
 */
export async function readOnchainQuotes(
  config: Config,
  provider: Provider = swapEstimateRpc(config),
  now = Date.now(),
): Promise<{ prices: UsdPrices; unlisted: TokenSymbol[] }> {
  const chain = config.fork?.chainId ?? config.chainId;
  const feeds = chain === 1 ? ethereumFeeds() : {};
  let oracle: Promise<Contract> | undefined;
  const fromAave = async (address: string) => {
    // On Sepolia the routing wrapper and Aave's WETH have different addresses.
    // The two mintable SEAL tokens have their own test oracle.
    const asset =
      chain === sepolia.chainId
        ? sepolia.assets.find(
            (a) => a.address.toLowerCase() === address.toLowerCase(),
          )
        : undefined;
    const source = asset?.testOracle
      ? new Contract(sepolia.mockAave.testOracle, ORACLE_ABI, provider)
      : await (oracle ??= aaveOracle(provider, config.aavePool));
    const priced =
      asset?.address === sepolia.weth ? sepolia.mockAave.priceWeth : address;
    const price = Number(await source.getAssetPrice(priced));
    if (!(price > 0)) throw new Error("No Aave price.");
    return price / AAVE_BASE;
  };
  const tokens = new Map<TokenSymbol, Config["tokens"][number]>();
  for (const token of config.tokens) tokens.set(token.symbol, token);
  const result: UsdPrices = {};
  const unlisted: TokenSymbol[] = [];
  await Promise.all(
    [...tokens.values()].map(async (token) => {
      let usd: number | undefined;
      // Aave reserves the zero address for its base currency. Asking it for ETH there returns $1.
      const address =
        token.address === ZeroAddress
          ? (config.sealPool?.weth ?? tokens.get("WETH")?.address)
          : token.address;
      if (!address || address === ZeroAddress) {
        unlisted.push(token.symbol);
        return;
      }
      const chainlink = feeds[address.toLowerCase()];
      if (chainlink)
        usd = await Promise.all(
          chainlink.map((feed) => readFeed(provider, feed, now)),
        ).then(
          (values) => values.reduce((a, b) => a * b, 1),
          () => undefined,
        );
      let noAavePrice = false;
      if (usd === undefined)
        usd = await fromAave(address).catch((error) => {
          noAavePrice = refused(error);
          return undefined;
        });
      if (usd === undefined && token.stablecoin) usd = 1;
      if (usd !== undefined && Number.isFinite(usd) && usd > 0)
        result[token.symbol] = { usd, updatedAt: now, source: "onchain" };
      else if (!chainlink && noAavePrice) unlisted.push(token.symbol);
    }),
  );
  return { prices: result, unlisted };
}

export async function readOnchainPrices(
  config: Config,
  provider: Provider = swapEstimateRpc(config),
  now = Date.now(),
): Promise<UsdPrices> {
  return (await readOnchainQuotes(config, provider, now)).prices;
}

const memory = new Map<number, UsdPrices>();
/** The last on-chain read of a chain, for callers outside React (gas estimates). */
export const onchainPriceMemory = (chainId: number) =>
  memory.get(chainId) ?? {};

/** Public quotes only, per chain: no holdings, addresses or account state. A reload values
 * the account from them (up to PRICE_SAVED_AGE) while the chain is read again. */
const savedKey = (chainId: number) =>
  `seal:public-onchain-prices:v2:${chainId}`;
function savedOnchainPrices(chainId: number): UsdPrices {
  try {
    return parseMarketQuotes(
      JSON.parse(localStorage.getItem(savedKey(chainId)) || "{}"),
    );
  } catch {
    return {};
  }
}
/** What this chain's quotes are now: the last reads, saved or in memory, up to PRICE_SAVED_AGE. */
const knownOnchainPrices = (chainId: number) =>
  parseMarketQuotes(
    mergeMarketQuotes(savedOnchainPrices(chainId), onchainPriceMemory(chainId)),
  );
const unlistedMemory = new Map<number, TokenSymbol[]>();
const NONE: TokenSymbol[] = [];

/** On-chain prices for `config`'s chain, read every minute, at once when `refresh` asks, and
 * when the page comes back into view. A token whose read fails keeps its last price: the
 * valuation decides whether that is still current (PRICE_FRESH_AGE) or an estimate. */
export function useOnchainPrices(enabled: boolean, config?: Config) {
  const [prices, setPrices] = useState<UsdPrices>(() =>
    enabled && config ? knownOnchainPrices(config.chainId) : {},
  );
  const [unlisted, setUnlisted] = useState<TokenSymbol[]>(NONE);
  const refresher = useRef<() => void>(() => {});
  useEffect(() => {
    if (!enabled || !config) return;
    let closed = false;
    setPrices(knownOnchainPrices(config.chainId));
    setUnlisted(unlistedMemory.get(config.chainId) ?? NONE);
    const read = async () => {
      if (document.hidden || closed) return;
      try {
        const next = await readOnchainQuotes(config);
        const known = parseMarketQuotes(
          mergeMarketQuotes(knownOnchainPrices(config.chainId), next.prices),
        );
        memory.set(config.chainId, known);
        unlistedMemory.set(config.chainId, next.unlisted);
        if (Object.keys(next.prices).length)
          try {
            localStorage.setItem(
              savedKey(config.chainId),
              JSON.stringify(known),
            );
          } catch {
            /* Optional public cache. */
          }
        if (closed) return;
        setPrices((previous) =>
          parseMarketQuotes(mergeMarketQuotes(previous, next.prices)),
        );
        setUnlisted((previous) =>
          previous.join() === next.unlisted.join() ? previous : next.unlisted,
        );
      } catch {
        /* Keep the last read; prices are estimates only. */
      }
    };
    const refresh = oneReadAtATime(read);
    refresher.current = refresh;
    refresh();
    const timer = setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      closed = true;
      refresher.current = () => {};
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [enabled, config]);
  const refresh = useCallback(() => refresher.current(), []);
  return {
    prices: enabled ? prices : EMPTY,
    unlisted: enabled ? unlisted : NONE,
    refresh,
  };
}
const EMPTY: UsdPrices = {};
