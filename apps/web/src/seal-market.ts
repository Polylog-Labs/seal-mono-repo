import { getAddress, isHexString } from "ethers";
import {
  intentFromWire,
  intentHash,
  marketClient,
  type Intent,
} from "@seal-pool/sdk/stark";
import { en } from "../../shared/i18n/core";
import { NoRelayerError } from "./relayer-pool";
import type { Config } from "./types";

export const MARKET_NOT_LISTED = en(
  "This network’s relayer doesn’t list swaps and orders yet. Nothing was proved or sent.",
);

export function sealMarketClient(url: string, signal: AbortSignal) {
  return marketClient({
    url,
    signal,
    fetch: (input, init) =>
      fetch(input, {
        ...init,
        signal,
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
      }),
  });
}

function bookVenue(config: Config) {
  const adapter = config.sealPool?.intentAdapter;
  if (!config.relayerUrl || !adapter)
    throw new NoRelayerError(MARKET_NOT_LISTED);
  return {
    url: config.relayerUrl,
    adapter: getAddress(adapter),
    chain: BigInt(config.chainId),
  };
}

function checkVenue(
  page: { adapter: string; chainId: string },
  venue: ReturnType<typeof bookVenue>,
) {
  if (
    getAddress(page.adapter) !== venue.adapter ||
    BigInt(page.chainId) !== venue.chain
  )
    throw new NoRelayerError("The relayer serves a different order book.");
}

export async function sealMarketReady(config: Config): Promise<boolean> {
  try {
    const venue = bookVenue(config);
    const market = sealMarketClient(venue.url, AbortSignal.timeout(8_000));
    checkVenue(await market.book(undefined, 1), venue);
    return true;
  } catch {
    return false;
  }
}

export async function publishSealIntent(
  config: Config,
  intent: Intent,
): Promise<void> {
  const venue = bookVenue(config);
  const market = sealMarketClient(venue.url, AbortSignal.timeout(15_000));
  checkVenue(await market.book(undefined, 1), venue);
  const expected = intentHash(venue.chain, venue.adapter, intent.terms);
  const receipt = await market.postIntent(intent);
  if (
    receipt.status !== "open" ||
    receipt.id.toLowerCase() !== expected ||
    receipt.expiresAt !== intent.terms.expiresAt.toString()
  )
    throw new NoRelayerError("The relayer did not acknowledge this order.");
}

/** Read public pages uniformly. Looking up each local order would identify this wallet's orders to the hub. */
export async function readSealBook(
  config: Config,
  signal?: AbortSignal,
  url?: string,
) {
  const venue = bookVenue(config);
  const market = sealMarketClient(
    url ?? venue.url,
    signal
      ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
      : AbortSignal.timeout(15_000),
  );
  const orders: { id: string; terms: Intent["terms"] }[] = [];
  let after = "0";
  for (;;) {
    const page = await market.book(after);
    checkVenue(page, venue);
    if (!/^\d+$/.test(page.next) || BigInt(page.next) < BigInt(after))
      throw new Error("Invalid order book cursor.");
    if (page.next === after && page.intents.length === 0) return orders;
    let last = BigInt(after);
    for (const row of page.intents) {
      const sequence = BigInt(row.sequence);
      if (
        sequence <= last ||
        sequence > BigInt(page.next) ||
        !isHexString(row.id, 32)
      )
        throw new Error("Invalid order book entry.");
      const { terms } = intentFromWire(row.intent);
      if (
        row.id.toLowerCase() !== intentHash(venue.chain, venue.adapter, terms)
      )
        throw new Error("The order book returned different intent terms.");
      orders.push({ id: row.id, terms });
      last = sequence;
    }
    if (BigInt(page.next) <= BigInt(after))
      throw new Error("Order book cursor stalled.");
    // Expired orders are filtered after paging. An empty page can still advance the cursor.
    after = page.next;
  }
}
