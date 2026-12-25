/**
 * The account's receive address on the hash-based pool, in the shape the screens read
 * (`useAccountOwners`'s): one SEAL address per account (SPEC §4.13), for both kinds of payment.
 * Payments to it are found by their memos when the account syncs; each new one is announced once,
 * with the chime and the bell.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PoolPosition } from "./types";
import { en } from "../../shared/i18n/core";
import type { TokenSymbol } from "./assets";
import { arrivalKeys, type ArrivedPayment } from "./payment-arrivals";
import type { OwnerBalances } from "./address-wallets";
import type { SealAccountWallet } from "./seal-account";
import { formatSwapAmount } from "./swap-amount";
import { positionSharesText, type ShareRate } from "./token-amount";
import type { Activity, Session } from "./types";
import { saveVault } from "./storage";

/** A payment that arrived by itself, as the account's history keeps it. */
export interface ArrivedNote {
  /** `arrivalKeys`'s: its commitment, or `commitment@leaf` for a second equal payment. */
  key: string;
  symbol: TokenSymbol;
  amount: string;
}

/**
 * Record, once, each payment that arrived by itself (a direct payment: final on arrival) in the
 * account's history, so Activity shows it as received, and keeps showing it after it is spent.
 * A note a move, a claimed link or a collection already names has its own row. Returns whether
 * anything was added (the account file then needs saving).
 */
export function recordArrivals(
  vault: Pick<Session["vault"], "activity">,
  arrived: readonly ArrivedNote[],
  now = Date.now(),
): boolean {
  let added = false;
  for (const n of arrived) {
    const id = `arrival:${n.key}`;
    const commitment = n.key.split("@")[0];
    const named = [
      id,
      `move:${commitment}`,
      `claim:${commitment}`,
      `collect:${commitment}`,
    ];
    // A collection's row also names its leaf (`collectRowId`).
    if (
      vault.activity.some(
        (item) =>
          named.includes(item.id) ||
          item.id.startsWith(`collect:${commitment}@`),
      )
    )
      continue;
    const entry: Activity = {
      id,
      kind: "receive",
      token: n.symbol,
      amount: n.amount,
      timestamp: now,
      txHash: "",
      address: 0,
    };
    vault.activity.unshift(entry);
    added = true;
  }
  return added;
}

/** What a payment of `shares` is worth now, "10 USDC": an Aave position's at the account's rate. */
export function arrivalAmount(
  position: Pick<PoolPosition, "symbol" | "decimals" | "mode">,
  shares: bigint,
  rate?: ShareRate,
) {
  return position.mode === "aave" && rate?.shares
    ? positionSharesText(position, shares, rate, "nearest")
    : `${formatSwapAmount(shares, position.decimals + (position.mode === "aave" ? 6 : 0), position.symbol, "nearest")} ${position.symbol}`;
}

export interface OwnerView {
  index: number;
  label: string;
  address: string;
  balances: OwnerBalances;
  error?: string;
  archived?: boolean;
}

const ONE_ADDRESS = en(
  "On this network every account has one payment address. Share it as often as you like: each payment to it is private.",
);

export function useSealOwners({
  session,
  wallet,
  positions,
  rates,
  syncedAt,
  onPaymentsReceived,
}: {
  session?: Session;
  wallet?: SealAccountWallet;
  positions: readonly PoolPosition[];
  /** Each position's share rate, as the same sync read it. */
  rates?: Readonly<Record<string, ShareRate>>;
  syncedAt: number;
  onPaymentsReceived?: (payments: ArrivedPayment[]) => void;
}) {
  const main = useMemo(
    () =>
      session && wallet
        ? {
            index: 0,
            address: wallet.paymentAddress(),
          }
        : undefined,
    [session, wallet],
  );
  /** Payments already seen by this page: the first sync's are not news. */
  const seen = useRef<Set<string> | undefined>(undefined);
  const [, setRound] = useState(0);
  useEffect(() => {
    seen.current = undefined;
  }, [wallet]);
  useEffect(() => {
    if (!wallet || !syncedAt) return;
    const arrived: ArrivedPayment[] = [];
    const notes = [
      ...wallet.claimable,
      ...wallet.spendable.filter((n) => n.source === "direct"),
    ];
    const first = !seen.current;
    const known = (seen.current ??= new Set());
    // Two equal payments to one request share a commitment and are two arrivals.
    const keys = arrivalKeys(
      notes.map((n) => ({
        commitment: n.proof.leaf.toString(),
        index: n.index,
      })),
    );
    /** Direct payments, every sync's, the first included: the history keeps each once. */
    const direct: ArrivedNote[] = [];
    for (const [i, n] of notes.entries()) {
      const key = keys[i];
      const position = positions.find((p) => BigInt(p.id) === n.note.asset);
      const amount =
        position && arrivalAmount(position, n.note.value, rates?.[position.id]);
      if (position && amount && n.kind !== 2)
        direct.push({ key, symbol: position.symbol as TokenSymbol, amount });
      if (known.has(key)) continue;
      known.add(key);
      if (first) continue;
      if (!position || !amount) continue;
      arrived.push({
        commitment: key,
        symbol: position.symbol as TokenSymbol,
        amount,
        refundable: n.kind === 2,
        address: 0,
      });
    }
    if (arrived.length) onPaymentsReceived?.(arrived);
    if (session && !session.locked && recordArrivals(session.vault, direct))
      void saveVault(session).catch(() => {});
    setRound((n) => n + 1);
  }, [wallet, syncedAt]);
  const refuse = useCallback(async (..._args: unknown[]): Promise<never> => {
    throw new Error(ONE_ADDRESS);
  }, []);
  return {
    main,
    owners: [] as (OwnerView & { archived: boolean })[],
    moving: undefined as
      | { display: string; label: string; index: number }
      | undefined,
    returned: [] as { index: number; label: string }[],
    autoMove: true,
    rename: refuse,
    archive: refuse,
    restore: refuse,
    dismissReturned: () => {},
    move: refuse,
    ownerWallet: async (_index: number) => wallet!,
    setAutoMove: async (_on: boolean) => {},
    refresh: async () => {},
    label: (index: number) =>
      index === 0 ? en("Main address") : `Address ${index}`,
  };
}
