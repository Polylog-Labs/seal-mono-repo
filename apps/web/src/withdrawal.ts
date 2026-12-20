import { getAddress } from "ethers";
import {
  payoutAssets,
  type PoolView,
  type PositionActionRelay,
  type readPayoutPreview,
} from "@seal-pool/sdk/stark";
import { en } from "../../shared/i18n/core";
import { reviewAmount } from "./order-terms";
import type { AmountRounding } from "./token-amount";

type Preview = Awaited<ReturnType<typeof readPayoutPreview>>;
type Fee = Pick<PositionActionRelay, "executor" | "publicFee">;

/** Show all stablecoin decimals so the payout, fee and debit add up on screen. */
export function withdrawalAmount(
  token: { decimals: number; symbol: string },
  units: bigint,
  rounding: AmountRounding,
) {
  const amount = reviewAmount(units, token.decimals, token.symbol, rounding);
  return token.decimals <= 8 ? (amount.title ?? amount.text) : amount.text;
}

/** A typed amount fixes the wallet payout. MAX fixes the shares spent instead.
 * A new fee (including a root commit or a different batch tier) changes the
 * other side of the quote. Never silently turn one request into the other. */
export function withdrawalRequest(
  preview: Preview,
  recipient: string,
  target: bigint | "max",
  available: bigint,
) {
  if (!recipient.trim())
    throw new Error("Choose the address this withdrawal goes to.");
  const address = getAddress(recipient.trim());
  if (target !== "max" && target <= 0n)
    throw new Error("Enter a positive amount.");
  const sharesFor = (relay?: Fee) =>
    target === "max" ? available : preview.sharesForNet(target, address, relay);
  return {
    address,
    sharesFor,
    price(relay?: Fee) {
      const shares = sharesFor(relay);
      if (shares > available)
        throw new Error(
          en(
            "Your balance can’t cover this amount plus the relay fee. Enter less or use MAX.",
          ),
        );
      const quote = preview.quote(shares);
      const fee = relay?.publicFee ?? 0n;
      if (quote.assets <= fee)
        throw new Error("The withdrawal is too small to cover its relay fee.");
      const assets = payoutAssets(quote, address, relay);
      // The SDK checks again before proving. Keep the existing tolerance for
      // MAX only. A token target must still be covered in full at that point.
      const floor = (assets * 995n) / 1000n;
      const minAssets =
        target === "max" ? (floor > fee ? floor : fee + 1n) : target + fee;
      return {
        shares,
        fee,
        assets,
        net: assets - fee,
        minAssets,
        debit: quote.assets,
        split: quote.index !== undefined,
      };
    },
  };
}

/** Whether `recipient` refused the ETH `hash` paid it. The pool then holds it until it claims. */
export const payoutDeferred = (
  logs: PoolView["logs"],
  hash: string,
  recipient: string,
) =>
  logs.some(
    (log) =>
      log.event === "PayoutDeferred" &&
      log.tx.toLowerCase() === hash.toLowerCase() &&
      log.payee.toLowerCase() === recipient.toLowerCase(),
  );

export const WITHDRAWAL_DEFERRED = en(
  "The receiving address refused the ETH, so the pool holds it for that address. Connect that address as your funding wallet to claim it.",
);
/** The receipt of such a withdrawal: title, amount label, description. */
export const DEFERRED_RESULT: [string, string, string] = [
  en("Withdrawal not received"),
  en("Held for the recipient"),
  WITHDRAWAL_DEFERRED,
];

/** Credit the receipt with what the pool actually paid. Aave may have
 * accrued yield since review. The history was already read by the wallet. */
export function settledWithdrawal(
  logs: PoolView["logs"],
  hash: string | undefined,
  position: string,
  recipient: string,
  shares: bigint,
) {
  if (!hash) return;
  for (let i = logs.length - 1; i >= 0; i--) {
    const log = logs[i];
    if (
      log.event === "Payout" &&
      log.tx.toLowerCase() === hash.toLowerCase() &&
      BigInt(log.positionId) === BigInt(position) &&
      log.recipient.toLowerCase() === recipient.toLowerCase() &&
      BigInt(log.shares) === shares
    )
      return {
        assets: BigInt(log.assets),
        net: BigInt(log.assets) - BigInt(log.fee),
        deferred: payoutDeferred(logs, hash, recipient),
      };
  }
}
