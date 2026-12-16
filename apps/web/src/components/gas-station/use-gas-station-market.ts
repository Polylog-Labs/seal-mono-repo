import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { en } from "../../../../shared/i18n/core";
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

/** Retain the previous reading through a failed poll and keep its block number. */
export type Reading<T> =
  | { state: "loading" }
  | { state: "ok"; value: T }
  | { state: "unavailable"; reason: string };
const reason = (error: unknown) =>
  error instanceof Error &&
  /RPC|Ethereum|Base|fee|block|chain/i.test(error.message)
    ? error.message
    : en("RPC unreachable");
/** Quotes older than this are not used to price anything. */
const PRICE_MAX_AGE = 15 * 60_000;

function useGasStationReads(
  urls: { ethereum: string; base: string },
  relayerUrl: string | undefined,
  feedSymbols: string[] | undefined,
) {
  const [ethereum, setEthereum] = useState<
    Reading<{ fees: EthereumFees; usd: Record<string, number> }>
  >({ state: "loading" });
  const [base, setBase] = useState<Reading<BaseFees>>({ state: "loading" });
  const [relayer, setRelayer] = useState<RelayerMarkup>();
  const [updatedAt, setUpdatedAt] = useState<number>();
  const [refreshing, setRefreshing] = useState(false);
  const running = useRef(false);
  const feeds = useMemo(
    () => (feedSymbols ? ethereumUsdFeeds(feedSymbols) : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [feedSymbols?.join()],
  );
  const refresh = useCallback(
    async (closed: () => boolean = () => false) => {
      if (running.current) return;
      running.current = true;
      setRefreshing(true);
      await Promise.all([
        // A failed refresh keeps the last good reading: a public RPC that refuses one request
        // should not blank a column that was fine two minutes ago.
        readEthereumFees(urls.ethereum, { feeds }).then(
          (value) => !closed() && setEthereum({ state: "ok", value }),
          (error) =>
            !closed() &&
            setEthereum((last) =>
              last.state === "ok"
                ? last
                : { state: "unavailable", reason: reason(error) },
            ),
        ),
        readBaseFees(urls.base, baseShapes()).then(
          (value) => !closed() && setBase({ state: "ok", value }),
          (error) =>
            !closed() &&
            setBase((last) =>
              last.state === "ok"
                ? last
                : { state: "unavailable", reason: reason(error) },
            ),
        ),
        readRelayerMarkup(relayerUrl).then(
          (value) => !closed() && setRelayer(value),
        ),
      ]);
      running.current = false;
      if (closed()) return;
      setUpdatedAt(Date.now());
      setRefreshing(false);
    },
    [urls.ethereum, urls.base, relayerUrl, feeds],
  );
  useEffect(() => {
    let closed = false;
    const isClosed = () => closed;
    void refresh(isClosed);
    const timer = setInterval(() => {
      if (!document.hidden) void refresh(isClosed);
    }, GAS_STATION_POLL_MS);
    return () => {
      closed = true;
      running.current = false;
      clearInterval(timer);
    };
  }, [refresh]);
  return {
    ethereum,
    base,
    relayer,
    updatedAt,
    refreshing,
    refresh: () => void refresh(),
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
