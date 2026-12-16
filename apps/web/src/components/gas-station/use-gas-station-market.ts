import { useEffect, useMemo, useRef, useState } from "react";
import { readFees, useFeeReading } from "./use-fee-reading";
import { usePriceSource } from "../../price-preferences";
import { useUsdPrices } from "../../prices";
import {
  GAS_STATION_POLL_MS,
  baseShapes,
  ethereumUsdFeeds,
  readBaseFees,
  readEthereumFees,
  readRelayerMarkup,
  type BaseFees,
  type EthereumFees,
  type RelayerMarkup,
} from "../../gas-station/gas-station";

/** Quotes older than this are not used to price anything. */
const PRICE_MAX_AGE = 15 * 60_000;

function useGasStationReads(
  urls: { ethereum: string; base: string },
  relayerUrl: string | undefined,
  feedSymbols: string[] | undefined,
) {
  const [ethereum, setEthereum] = useFeeReading<{
    fees: EthereumFees;
    usd: Record<string, number>;
  }>();
  const [base, setBase] = useFeeReading<BaseFees>();
  const [relayer, setRelayer] = useState<RelayerMarkup>();
  const [refreshing, setRefreshing] = useState(false);
  const feeds = useMemo(
    () => (feedSymbols ? ethereumUsdFeeds(feedSymbols) : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [feedSymbols?.join()],
  );
  // Polling, returning to the app and an explicit refresh share one request
  // per set of endpoints. A late response from an old endpoint has no owner.
  const reload = useRef<() => void>(() => {});
  useEffect(() => {
    let closed = false;
    let running = false;
    let lastPoll = 0;
    setEthereum({ state: "loading" });
    setBase({ state: "loading" });
    setRelayer(undefined);
    const active = () => !closed;

    async function refresh() {
      if (running || closed) return;
      running = true;
      lastPoll = Date.now();
      setRefreshing(true);
      try {
        await Promise.all([
          readFees(
            readEthereumFees(urls.ethereum, { feeds }),
            setEthereum,
            active,
          ),
          readFees(readBaseFees(urls.base, baseShapes()), setBase, active),
          readRelayerMarkup(relayerUrl).then((value) => {
            if (!closed) setRelayer(value);
          }),
        ]);
      } finally {
        running = false;
        if (!closed) setRefreshing(false);
      }
    }
    const poll = () => {
      if (!document.hidden) void refresh();
    };
    const resume = () => {
      if (Date.now() - lastPoll >= GAS_STATION_POLL_MS) poll();
    };
    reload.current = refresh;
    void refresh();
    const timer = setInterval(poll, GAS_STATION_POLL_MS);
    document.addEventListener("visibilitychange", resume);
    return () => {
      closed = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [urls.ethereum, urls.base, relayerUrl, feeds, setBase, setEthereum]);
  return {
    ethereum,
    base,
    relayer,
    updatedAt:
      ethereum.state === "ok" &&
      base.state === "ok" &&
      !ethereum.cached &&
      !base.cached
        ? Math.min(ethereum.receivedAt, base.receivedAt)
        : undefined,
    refreshing,
    refresh: () => reload.current(),
  };
}

/** Share network prices without passing a wallet or a relayer to Sandbox. */
export function useGasStationMarket(
  urls: { ethereum: string; base: string },
  symbols: string[],
  relayerUrl?: string,
) {
  const source = usePriceSource();
  const reads = useGasStationReads(
    urls,
    relayerUrl,
    source === "onchain" ? symbols : undefined,
  );
  // The default uses Chainlink through the same Ethereum RPC. Only the optional
  // fast price source enables Binance and SEAL’s price feed.
  const { prices } = useUsdPrices(source === "binance");
  const now = Date.now();
  const fresh = (quote?: { usd: number; updatedAt: number }) =>
    quote && now - quote.updatedAt < PRICE_MAX_AGE ? quote.usd : undefined;
  const chainUsd =
    reads.ethereum.state === "ok" ? reads.ethereum.value.usd : {};
  const usdOf = (token: string) =>
    source === "onchain"
      ? token === "WETH"
        ? chainUsd.ETH
        : chainUsd[token]
      : fresh(prices[token as keyof typeof prices]);
  return { reads, source, usdOf };
}
