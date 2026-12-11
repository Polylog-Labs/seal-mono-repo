/**
 * Plain figures the hash-based app shows: balances per position, payments, actions in flight. Read
 * from a synced `PositionWallet`; nothing here proves or sends.
 */
import {
  isFinalInFlight,
  otherMode,
  type InFlightRecord,
  type PoolPosition,
  type PositionWallet,
} from "@seal-pool/sdk/stark";
import { formatUnits, parseUnits } from "ethers";
import { en } from "../../shared/i18n/core";

export interface PositionBalance {
  position: PoolPosition;
  shares: bigint;
  /** What the shares redeem for now, in the token's units (`previewRedeem`). */
  assets: bigint;
  notes: number;
}

export interface PaymentRow {
  commitment: string;
  direction: "incoming" | "outgoing";
  status: "claimable" | "pending" | "spent";
  position: PoolPosition;
  shares: bigint;
  /** What the shares redeem for now. */
  assets: bigint;
  /** Unix seconds when a refund opens; undefined until a root holds the payment. */
  refundableAt?: number;
  /** What the account sent it as. */
  kind?: "pending" | "link" | "direct";
}

export interface AnnouncedRow {
  commitment: string;
  position: PoolPosition;
  shares: bigint;
  assets: bigint;
}

export interface AccountFigures {
  balances: PositionBalance[];
  payments: PaymentRow[];
  announced: AnnouncedRow[];
  direct: {
    commitment: string;
    position: PoolPosition;
    shares: bigint;
    assets: bigint;
  }[];
  inFlight: InFlightRecord[];
  chainTime: number;
  syncedAt: number;
}

/** Everything the screens show, from one sync. */
export async function readFigures(
  wallet: PositionWallet,
): Promise<AccountFigures> {
  const listed = await wallet.balances();
  const balances = await Promise.all(
    listed.map(async ({ position, shares, notes }) => ({
      position,
      shares,
      notes,
      assets: shares
        ? ((await wallet.pool.previewRedeem(
            BigInt(position.id),
            shares,
          )) as bigint)
        : 0n,
    })),
  );
  const find = (id: string) => wallet.position(id);
  const worth = async (id: string, shares: bigint) =>
    shares
      ? ((await wallet.pool.previewRedeem(BigInt(id), shares)) as bigint)
      : 0n;
  const sent = new Map(wallet.state.sent.map((s) => [s.cm, s.kind]));
  const payments = await Promise.all(
    (await wallet.payments()).map(async (p) => ({
      commitment: p.commitment,
      direction: p.direction,
      status: p.status,
      position: find(p.position),
      shares: p.shares,
      assets: await worth(p.position, p.shares),
      refundableAt:
        p.refundableAt === undefined ? undefined : Number(p.refundableAt),
      kind: sent.get(p.commitment),
    })),
  );
  const announced = await Promise.all(
    wallet.state.announced.map(async (a) => ({
      commitment: a.cm,
      position: find(a.position),
      shares: BigInt(a.shares),
      assets: await worth(a.position, BigInt(a.shares)),
    })),
  );
  const direct = await Promise.all(
    wallet.state.sent
      .filter((s) => s.kind === "direct")
      .map(async (s) => ({
        commitment: s.cm,
        position: find(s.position),
        shares: BigInt(s.shares),
        assets: await worth(s.position, BigInt(s.shares)),
      })),
  );
  return {
    balances,
    payments,
    announced,
    direct,
    inFlight: wallet.inFlight(),
    chainTime: Number(wallet.chainTime),
    syncedAt: Date.now(),
  };
}

/** Records still waiting for the chain. */
export const openInFlight = (records: readonly InFlightRecord[]) =>
  records.filter((r) => !isFinalInFlight(r.state));

/** The same token's other position (idle ↔ Aave), when the pool lists it. */
export function conversionTarget(
  positions: readonly PoolPosition[],
  id: string,
): PoolPosition | undefined {
  const other = BigInt(otherMode(id));
  return positions.find((p) => BigInt(p.id) === other);
}

/** "ETH · Idle", for code; the screens translate it with `positionName`. */
export const positionLabel = (p: PoolPosition) =>
  `${p.symbol} · ${p.mode === "aave" ? "Aave" : "Idle"}`;

export function formatAmount(value: bigint, decimals: number) {
  const text = formatUnits(value, decimals);
  const [whole, fraction = ""] = text.split(".");
  const kept = fraction.slice(0, 6).replace(/0+$/, "");
  const grouped = BigInt(whole).toLocaleString("en-US");
  return kept ? `${grouped}.${kept}` : grouped;
}

/** An amount typed in the token's units, or an English error. */
export function parseAmount(text: string, decimals: number): bigint {
  const value = text.trim().replaceAll(",", "");
  if (!/^\d*\.?\d*$/.test(value) || !/\d/.test(value))
    throw new Error(en("Enter an amount."));
  const [, fraction = ""] = value.split(".");
  if (fraction.length > decimals)
    throw new Error(en("This asset has fewer decimal places."));
  const parsed = parseUnits(value, decimals);
  if (parsed <= 0n) throw new Error(en("Enter an amount above zero."));
  return parsed;
}

/**
 * The shares of `balance` worth `assets` now: all of them for the whole balance or more, else the
 * proportion rounded up, so the payout is never short of the amount.
 */
export function sharesFor(balance: PositionBalance, assets: bigint): bigint {
  if (balance.shares === 0n || balance.assets === 0n)
    throw new Error(
      "Your private balance in this position is too low for this amount.",
    );
  if (assets >= balance.assets) {
    if (assets > balance.assets)
      throw new Error(
        "Your private balance in this position is too low for this amount.",
      );
    return balance.shares;
  }
  const shares =
    (assets * balance.shares + balance.assets - 1n) / balance.assets;
  return shares > balance.shares ? balance.shares : shares;
}

/** The assets `shares` of `balance` are worth, at the balance's own rate. */
export const assetsOf = (balance: PositionBalance, shares: bigint) =>
  balance.shares === 0n ? 0n : (shares * balance.assets) / balance.shares;
