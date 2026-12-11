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
import type { Session } from "./types";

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
  syncedAt,
  onPaymentsReceived,
}: {
  session?: Session;
  wallet?: SealAccountWallet;
  positions: readonly PoolPosition[];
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
    for (const [i, n] of notes.entries()) {
      const key = keys[i];
      if (known.has(key)) continue;
      known.add(key);
      if (first) continue;
      const position = positions.find((p) => BigInt(p.id) === n.note.asset);
      if (!position) continue;
      arrived.push({
        commitment: key,
        symbol: position.symbol as TokenSymbol,
        amount: `${formatSwapAmount(n.note.value, position.decimals + (position.mode === "aave" ? 6 : 0))} ${position.symbol}`,
        refundable: n.kind === 2,
        address: 0,
      });
    }
    if (arrived.length) onPaymentsReceived?.(arrived);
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
