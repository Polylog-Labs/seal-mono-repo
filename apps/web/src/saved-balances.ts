import { getBytes, hexlify } from "ethers";
import { parse, stringify } from "./account-codec";
import { poolPreviewRedeem, type VaultTotals } from "./vault-math";
import type { PoolNotes } from "./overview-status";
import type { Session } from "./types";

export interface PositionBalance {
  shares: bigint;
  assets: bigint;
  shareDecimals: number;
}

/**
 * What the last sync valued the account's positions at: the public totals of each vault it held,
 * and every vault's share decimals. Which vaults it held is private, so it is kept encrypted with
 * the account's own key. With them, the pool's notes as that sync counted them, for the Overview's
 * privacy card (how many came after the account's last deposit says when it deposited).
 */
export interface SavedRates {
  totals: Record<string, VaultTotals>;
  decimals: Record<string, number>;
  notes?: PoolNotes;
  /** Each held position's spendable shares as that sync counted them: the next unlock shows them
   * at once, before its own sync. */
  shares?: Record<string, bigint>;
}

const ratesKey = (session: Pick<Session, "storageKey">) =>
  `seal:account-rates:v1:${session.storageKey}`;
const RATES_DATA = new TextEncoder().encode("seal-account-rates:1");

export async function saveRates(
  session: Pick<Session, "storageKey" | "encryptionKey">,
  rates: SavedRates,
) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: RATES_DATA },
    session.encryptionKey,
    new TextEncoder().encode(stringify(rates)),
  );
  try {
    localStorage.setItem(
      ratesKey(session),
      JSON.stringify({ iv: hexlify(iv), data: hexlify(new Uint8Array(data)) }),
    );
  } catch {
    /* Optional: without it the next unlock reads the rates from the chain. */
  }
}

export async function readRates(
  session: Pick<Session, "storageKey" | "encryptionKey">,
): Promise<SavedRates | undefined> {
  try {
    const { iv, data } = JSON.parse(localStorage.getItem(ratesKey(session))!);
    const rates = parse<SavedRates>(
      new TextDecoder().decode(
        await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: new Uint8Array(getBytes(iv)),
            additionalData: RATES_DATA,
          },
          session.encryptionKey,
          new Uint8Array(getBytes(data)),
        ),
      ),
    );
    const amount = (value: unknown) => typeof value === "bigint" && value >= 0n;
    if (
      Object.values(rates.totals).every(
        (t) =>
          amount(t.totalAssets) &&
          amount(t.totalSupply) &&
          amount(t.poolShares) &&
          amount(t.virtualShares) &&
          t.virtualShares! > 0n,
      ) &&
      Object.values(rates.decimals).every(Number.isSafeInteger)
    ) {
      const count = (value: unknown) =>
        Number.isSafeInteger(value) && (value as number) >= 0;
      const { notes, shares, ...kept } = rates as SavedRates;
      const valued: SavedRates = kept;
      // A malformed count or share is only left out: the rest can still show.
      if (
        notes &&
        count(notes.total) &&
        (notes.since === undefined || count(notes.since))
      )
        valued.notes = notes;
      if (shares && Object.values(shares).every(amount)) valued.shares = shares;
      return valued;
    }
  } catch {
    /* None saved yet, or saved with another key. */
  }
  return undefined;
}

/**
 * The account's balances as its last sync left them: its saved shares valued at the saved totals,
 * with nothing read from the chain. Undefined when no shares were saved, or a held position has no
 * saved totals: the sync then brings the balance.
 */
export function savedBalances<P extends { id: string }>(
  positions: readonly P[],
  rates: SavedRates | undefined,
  shareDecimals: (position: P) => number,
): Record<string, PositionBalance> | undefined {
  if (!rates?.shares) return undefined;
  const balances: Record<string, PositionBalance> = {};
  for (const p of positions) {
    const key = p.id.toLowerCase();
    const held = rates.shares[key] ?? 0n;
    const totals = rates.totals[key];
    if (held && !totals) return undefined;
    let assets = 0n;
    try {
      if (held) assets = poolPreviewRedeem(totals, held);
    } catch {
      return undefined;
    }
    balances[p.id] = {
      shares: held,
      assets,
      shareDecimals: rates.decimals[key] ?? shareDecimals(p),
    };
  }
  return balances;
}
