import { useEffect, useMemo, useState } from "react";
import { vaultTotals, convertToAssets } from "./vault-math";
import { readSealBook } from "./seal-market";
import type { IntentTerms } from "@seal-pool/sdk/stark";
import type { Config } from "./types";
import { withIntentHub } from "./intent-directory";
import { accountRpc } from "./rpc";
import type { BookOrder } from "./components/trade/order-book";

/** Assets per whole share of a position, and the size of that share in base units. */
type Rate = { assets: bigint; unit: bigint };
const REFRESH_MS = 15_000;

/** What a fill would credit the owner at `now`, per the Dutch auction in the adapter. */
export function intentAmountAt(
  terms: Pick<
    IntentTerms,
    "auctionStart" | "auctionEnd" | "startAmount" | "endAmount"
  >,
  now: bigint,
) {
  if (now <= terms.auctionStart || terms.auctionEnd <= terms.auctionStart)
    return now <= terms.auctionStart ? terms.startAmount : terms.endAmount;
  if (now >= terms.auctionEnd) return terms.endAmount;
  return (
    terms.startAmount -
    ((terms.startAmount - terms.endAmount) * (now - terms.auctionStart)) /
      (terms.auctionEnd - terms.auctionStart)
  );
}

export interface IntentBook {
  /** Open intents from the order hub, in tokens, keyed by asset symbol. */
  orders: BookOrder[];
  /** Converts position shares to the position's token, once rates are known. */
  assets: (position: string, shares: bigint) => bigint | undefined;
  status: "off" | "loading" | "ready" | "error";
  /** The ids the hub listed at its last read, lowercase: a new set at each read. */
  listed?: ReadonlySet<string>;
}

/**
 * The public order book: every open intent the hub lists, priced at what its
 * auction would credit now. Reading it reveals nothing about this account.
 */
export function useIntentBook(
  config: Config,
  enabled: boolean,
  mine: ReadonlySet<string>,
  /** This account's open orders: shown at once, and while the hub is unreachable. */
  own: readonly { id: string; terms: IntentTerms }[] = [],
): IntentBook {
  const [state, setState] = useState<{
    intents: { id: string; terms: IntentTerms }[];
    rates: Record<string, Rate>;
    status: IntentBook["status"];
  }>({ intents: [], rates: {}, status: enabled ? "loading" : "off" });
  const positions = config.walletDeployment?.positions ?? [];
  useEffect(() => {
    if (!enabled || !config.relayerUrl) {
      setState({ intents: [], rates: {}, status: "off" });
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const provider = accountRpc(config);
    async function read() {
      // Each vault's own share price, one share at a time: the pool's preview
      // refuses amounts larger than a vault holds, and one failing vault must
      // not hide the others. Prices come from the chain, so a hub outage does
      // not hide them either.
      const entries = await Promise.all(
        positions.map(async (position) => {
          try {
            const totals = await vaultTotals(
              { provider, pool: config.pool },
              position.id,
            );
            const unit =
              10n **
              BigInt(position.decimals + (position.mode === "aave" ? 6 : 0));
            const assets = convertToAssets(totals, unit);
            return [position.id.toLowerCase(), { assets, unit }] as const;
          } catch {
            return undefined;
          }
        }),
      );
      if (controller.signal.aborted) return;
      const found = entries.filter((entry) => entry !== undefined);
      const rates: Record<string, Rate> | undefined = found.length
        ? Object.fromEntries(found)
        : undefined;
      try {
        const { value: intents } = await withIntentHub(
          config,
          (url) => readSealBook(config, controller.signal, url),
          fetch,
          controller.signal,
        );
        if (!controller.signal.aborted)
          setState((previous) => ({
            intents,
            rates: { ...previous.rates, ...rates },
            status: "ready",
          }));
      } catch {
        if (!controller.signal.aborted)
          setState((previous) => ({
            ...previous,
            rates: { ...previous.rates, ...rates },
            status: "error",
          }));
      }
      if (!controller.signal.aborted)
        timer = setTimeout(() => void read(), REFRESH_MS);
    }
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [config, enabled]);
  const assets = (position: string, shares: bigint) => {
    const rate = state.rates[position.toLowerCase()];
    return rate === undefined ? undefined : (shares * rate.assets) / rate.unit;
  };
  const now = BigInt(Math.floor(Date.now() / 1000));
  const orders: BookOrder[] = [];
  const listed = useMemo(
    () => new Set(state.intents.map(({ id }) => id.toLowerCase())),
    [state.intents],
  );
  for (const { id, terms } of [
    ...state.intents,
    ...own.filter(({ id }) => !listed.has(id.toLowerCase())),
  ]) {
    const sell = positions.find(
        (p) => p.id.toLowerCase() === terms.sellPosition.toLowerCase(),
      ),
      buy = positions.find(
        (p) => p.id.toLowerCase() === terms.buyPosition.toLowerCase(),
      );
    const sold = sell && assets(sell.id, terms.sellShares);
    if (!sell || !buy || sold === undefined || terms.expiresAt < now) continue;
    orders.push({
      source: sell.symbol,
      destination: buy.symbol,
      sell: Number(sold) / 10 ** sell.decimals,
      receive: Number(intentAmountAt(terms, now)) / 10 ** buy.decimals,
      mine: mine.has(id.toLowerCase()) || !listed.has(id.toLowerCase()),
    });
  }
  return {
    orders,
    assets,
    status: state.status,
    listed: state.status === "ready" ? listed : undefined,
  };
}
