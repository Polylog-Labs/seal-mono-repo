import { en } from "../../shared/i18n/core";
import type { PoolView } from "@seal-pool/sdk/stark";
import type { RecipientWarning } from "./recipient-checks";

export const EXACT_CREDIT_WARNING = en(
  "This amount matches the share count of a public deposit or credit. An observer could use the match to link activity, and unrelated credits can have the same share count. Withdrawing a different amount avoids this exact match.",
);
export const WITHDRAWAL_HISTORY_NOTICE = en(
  "Privacy checks compare share amounts with deposits in the pool history synced on this device. Deposit events do not identify the funding wallet.",
);

/** Direct deposits and adapter credits both emit Deposit in the pool's own history. */
export function exitWarnings({
  logs, position, shares,
}: { logs: PoolView["logs"]; position: string; shares: bigint }): RecipientWarning[] {
  const matches = shares > 0n && logs.some(log =>
    log.event === "Deposit" && BigInt(log.positionId) === BigInt(position) && BigInt(log.shares) === shares
  );
  return matches ? [{level: "warning", kind: "privacy", message: EXACT_CREDIT_WARNING}] : [];
}

/** A uniform random number in [0, 1), from the browser's secure generator. */
export function secureRandom(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
}

/** `value` rounded down to `digits` significant digits, in its own base units. Every token's
 * display unit is a power of ten of them, so the shown amount is rounded the same way. */
export function roundDown(value: bigint, digits: number): bigint {
  if (value <= 0n) return 0n;
  const length = value.toString().length;
  if (length <= digits) return value;
  const scale = 10n ** BigInt(length - digits);
  return (value / scale) * scale;
}

/** Fewest and most basis points of the balance that "Max" leaves behind on a public exit. */
export const EXIT_DUST_BPS = { min: 10, max: 100 } as const;

/**
 * "Max" for a public exit: the balance less a random 0.1–1%, rounded down to three significant
 * digits. The exact balance is often one deposit's exact shares, which would link the exit to it;
 * what stays behind remains in the private balance.
 */
export function exitMaximum(
  available: bigint,
  random: () => number = secureRandom,
): bigint {
  if (available <= 0n) return 0n;
  const span = EXIT_DUST_BPS.max - EXIT_DUST_BPS.min + 1;
  const bps = BigInt(
    EXIT_DUST_BPS.min + Math.min(span - 1, Math.floor(random() * span)),
  );
  const dust = (available * bps + 9_999n) / 10_000n;
  const left = available - (dust > 0n ? dust : 1n);
  return roundDown(left > 0n ? left : 0n, 3);
}

/**
 * A round amount near `value` (base units) for a deposit, or undefined when it is round already:
 * rounded down to two significant digits, as other people's deposits commonly are.
 */
export function roundDepositSuggestion(value: bigint): bigint | undefined {
  if (value <= 0n) return undefined;
  const round = roundDown(value, 2);
  return round === value || round <= 0n ? undefined : round;
}
