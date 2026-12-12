import type { BalanceQuote } from "../balance-display";
// Sandbox display values only. Never import into live account accounting.
export type DemoAccrual = BalanceQuote & { value: number };
export const demoAccrualKey = (scope: string) =>
  `seal:preview-accrual:v1:${scope}`;

/** This quote's anchor, or a fresh one (the principal, from now) when none is saved for it. */
export function readDemoAccrual(
  scope: string,
  quote: BalanceQuote,
  now = Date.now(),
): DemoAccrual {
  return (
    savedDemoAccrual(scope, quote, now) ?? {
      ...quote,
      fetchedAt: now,
      value: quote.balance,
    }
  );
}

/** The saved anchor when it is this quote's (the same principal and holdings); otherwise none. */
export function savedDemoAccrual(
  scope: string,
  quote: BalanceQuote,
  now = Date.now(),
): DemoAccrual | undefined {
  try {
    const saved = JSON.parse(
      localStorage.getItem(demoAccrualKey(scope)) || "null",
    );
    if (
      saved &&
      saved.balance === quote.balance &&
      saved.holdingsKey === quote.holdingsKey &&
      typeof saved.value === "number" &&
      Number.isFinite(saved.value) &&
      saved.value >= 0 &&
      typeof saved.apr === "number" &&
      Number.isFinite(saved.apr) &&
      saved.apr >= -10 &&
      saved.apr <= 10 &&
      Number.isSafeInteger(saved.fetchedAt) &&
      saved.fetchedAt > 0
    ) {
      // A backwards clock (an anchor in the future) earns nothing extra, but
      // re-anchors now so the estimate keeps moving instead of freezing until
      // the clock catches up.
      return saved.fetchedAt > now ? { ...saved, fetchedAt: now } : saved;
    }
  } catch {
    /* Optional browser storage; a mounted simulation still works. */
  }
  return undefined;
}

/**
 * Another tab's anchor to follow: this quote's, at this quote's rate. A tab that read its rates
 * at another time has another rate; following it, then re-anchoring at this tab's own rate, would
 * have the two tabs re-anchor each other's figure forever.
 */
export function followedDemoAccrual(scope: string, quote: BalanceQuote) {
  const saved = savedDemoAccrual(scope, quote);
  return saved?.apr === quote.apr ? saved : undefined;
}

export function saveDemoAccrual(scope: string, snapshot: DemoAccrual) {
  try {
    const value = JSON.stringify(snapshot);
    if (localStorage.getItem(demoAccrualKey(scope)) !== value)
      localStorage.setItem(demoAccrualKey(scope), value);
  } catch {
    /* Storage can be disabled or full. */
  }
}
