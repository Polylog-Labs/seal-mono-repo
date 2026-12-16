import { extrapolate } from "./math";

export interface BalanceQuote {
  balance: number;
  apr: number;
  fetchedAt: number;
  holdingsKey: string;
}

/** Illustration only. Never used to value a wallet's confirmed funds. */
export class SimulatedBalanceDisplay {
  private interest = 0;
  constructor(
    private quote: BalanceQuote,
    savedValue = quote.balance,
  ) {
    this.interest = savedValue - quote.balance;
  }

  update(next: BalanceQuote, now: number) {
    const earned = this.value(now) - this.quote.balance;
    const retained =
      this.quote.balance > 0
        ? Math.min(1, next.balance / this.quote.balance)
        : 0;
    this.interest =
      next.holdingsKey === this.quote.holdingsKey ? earned * retained : 0;
    this.quote = { ...next, fetchedAt: now };
  }

  value(now: number) {
    const { balance, apr, fetchedAt } = this.quote;
    const seconds = Math.max(0, now - fetchedAt) / 1000;
    // Same APR -> APY convention as the sandbox forecast, including time away.
    return (
      (balance + this.interest) *
      Math.exp(Math.max(-50, Math.min(50, (apr * seconds) / YEAR_SECONDS)))
    );
  }
  snapshot() {
    return { ...this.quote, value: this.quote.balance + this.interest };
  }
}

const YEAR_SECONDS = 365 * 24 * 60 * 60;
const cents = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** Estimated-interest digits shown after the cents. */
export const EXTRA_DIGITS = 6;

/** All displayed digits come from a single estimate, including fast decimals. */
export function balanceDigits(value: number) {
  // At 1e21 toFixed switches to exponential notation without a decimal point.
  if (!Number.isFinite(value)) return { main: "—", extra: "" };
  if (value >= 1e21)
    return { main: cents.format(value), extra: "0".repeat(EXTRA_DIGITS) };
  // Round once so the cents and extra digits carry together at a boundary.
  const [whole, fraction] = Math.max(0, value)
    .toFixed(2 + EXTRA_DIGITS)
    .split(".");
  return {
    main: cents.format(Number(`${whole}.${fraction.slice(0, 2)}`)),
    extra: fraction.slice(2),
  };
}

/** Keep dust distinct from zero. Only a live estimate needs digits after the cents. */
export function compactDigits(value: number, accruing = false) {
  if (value > 0 && value < 0.01) return { main: "<$0.01", extra: "" };
  const { main, extra } = balanceDigits(value);
  return { main, extra: accruing && value > 0 ? extra : "" };
}

/** Display-only yield estimate between checks. Spending uses confirmed token integers. */
export class BalanceDisplay {
  private correction = 0;
  private correctedAt = 0;
  private duration = 1200;

  constructor(private quote: BalanceQuote) {}

  update(next: BalanceQuote, now: number) {
    const previous = this.value(now);
    const target = extrapolate(
      next.balance,
      next.apr,
      (now - next.fetchedAt) / 1000,
      Infinity,
    );
    const difference = previous - target;
    const perSecond = Math.max(0, (next.balance * next.apr) / YEAR_SECONDS);
    // Only soften small yield/rounding corrections (at most one cent and ten
    // seconds of yield). Principal changes, losses and long-offline catch-up
    // take effect in the estimate at once; the figure on screen rolls to them
    // over 0.8 s (balance-motion.ts).
    const limit = Math.min(0.01, Math.max(perSecond * 10, 0.000002));
    this.correction =
      perSecond > 0 &&
      next.holdingsKey === this.quote.holdingsKey &&
      Math.abs(difference) <= limit
        ? difference
        : 0;
    // Give a slightly older block time to catch up without a backwards tick.
    this.duration = Math.max(
      1200,
      perSecond ? (2000 * Math.abs(this.correction)) / perSecond : 1200,
    );
    this.correctedAt = now;
    this.quote = next;
  }

  value(now: number) {
    const age = (now - this.quote.fetchedAt) / 1000;
    const target = extrapolate(
      this.quote.balance,
      this.quote.apr,
      age,
      Infinity,
    );
    const t = Math.min(
      1,
      Math.max(0, (now - this.correctedAt) / this.duration),
    );
    const remaining = 1 - t * t * (3 - 2 * t);
    return Math.max(0, target + this.correction * remaining);
  }
}
