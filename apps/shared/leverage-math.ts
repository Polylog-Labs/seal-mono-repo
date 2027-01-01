// Pure estimate maths for the leverage calculator: no DOM, no I/O.
//
// A long's margin and collateral are the pair's base asset (WETH) and its debt is the quote
// stablecoin. A short's margin and collateral are the quote stablecoin (a short sells the
// borrowed base asset into stable collateral), so a short's margin value is M = m × 1 in quote
// units, and a long's is M = m × P0.

export type Direction = "long" | "short";

/** Numeric inputs of one estimate. Prices are quote units per base unit. */
export interface CalculatorInputs {
  direction: Direction;
  /** P0: the current price. */
  currentPrice: number;
  /** P1: the expected price. */
  expectedPrice: number;
  /** L: notional ÷ margin value, within [1, 5]. */
  leverage: number;
  /** m: margin in the collateral asset (base for a long, quote for a short). */
  margin: number;
  /** Liquidation threshold of the collateral asset, in (0, 1]. */
  liquidationThreshold: number;
}

/** The position valued at one price. Amounts are quote units. */
export interface PriceOutcome {
  price: number;
  equity: number;
  pnl: number;
  /** P&L ÷ margin value, as a fraction. */
  returnOnMargin: number;
  /** The price is at or beyond the liquidation price. */
  liquidated: boolean;
}

export interface CalculatorResult {
  /** M: margin value in quote units. */
  marginValue: number;
  /** N: notional, M × L. */
  notional: number;
  /** Position size in base units: collateral c for a long, debt u for a short. */
  size: number;
  /** Collateral: c base units for a long, C quote units for a short. */
  collateral: number;
  /** Debt: D quote units for a long, u base units for a short. */
  debt: number;
  /** Price at which health reaches 1; undefined without debt. */
  liquidationPrice?: number;
  now: PriceOutcome;
  expected: PriceOutcome;
}

/** WETH's and USDC's Aave V3 Ethereum liquidation thresholds, for volatile and stable collateral. */
export const LIQUIDATION_THRESHOLDS = {
  volatile: 0.83,
  stable: 0.78,
} as const;

const MIN_LEVERAGE = 1;
const MAX_LEVERAGE = 5;

const positive = (value: number) => Number.isFinite(value) && value > 0;

/**
 * Parses a typed amount ("2,714.01" or "2714."); undefined unless finite and > 0. A comma groups
 * thousands only where a thousands comma can stand. Otherwise one comma is the decimal separator
 * of many keyboards: "1,5" is 1.5, never 15.
 */
export function parsePositive(text: string) {
  const typed = text.replace(/\s/g, "");
  const clean = /^[1-9]\d{0,2}(?:,\d{3})+(?:\.\d*)?$/.test(typed)
    ? typed.replaceAll(",", "")
    : typed.replace(/^([^.,]*),([^.,]*)$/, "$1.$2");
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(clean)) return undefined;
  const value = Number(clean);
  return positive(value) ? value : undefined;
}

export function validInputs(inputs: CalculatorInputs) {
  return (
    positive(inputs.currentPrice) &&
    positive(inputs.expectedPrice) &&
    positive(inputs.margin) &&
    Number.isFinite(inputs.leverage) &&
    inputs.leverage >= MIN_LEVERAGE &&
    inputs.leverage <= MAX_LEVERAGE &&
    positive(inputs.liquidationThreshold) &&
    inputs.liquidationThreshold <= 1
  );
}

function position(inputs: CalculatorInputs) {
  const leverage = Math.min(
    MAX_LEVERAGE,
    Math.max(MIN_LEVERAGE, inputs.leverage),
  );
  const lt = inputs.liquidationThreshold;
  const p0 = inputs.currentPrice;
  const value =
    inputs.direction === "long" ? inputs.margin * p0 : inputs.margin;
  const notional = value * leverage;
  if (inputs.direction === "long") {
    const collateral = notional / p0; // c: base units, also the size
    const debt = notional - value; // D: quote units
    return {
      value,
      notional,
      size: collateral,
      collateral,
      debt,
      liquidationPrice: debt > 0 ? debt / (collateral * lt) : undefined,
    };
  }
  const borrowed = notional / p0; // u: base units, also the size
  const collateral = value + notional; // C: quote units
  return {
    value,
    notional,
    size: borrowed,
    collateral,
    debt: borrowed,
    liquidationPrice: (collateral * lt) / borrowed,
  };
}

/** Equity and P&L if the price moves to `price`, before any liquidation. */
export function outcomeAt(
  inputs: CalculatorInputs,
  price: number,
): PriceOutcome {
  const p = position(inputs);
  const long = inputs.direction === "long";
  const equity = long
    ? p.collateral * price - p.debt
    : p.collateral - p.debt * price;
  const pnl = equity - p.value;
  return {
    price,
    equity,
    pnl,
    returnOnMargin: pnl / p.value,
    liquidated:
      p.liquidationPrice !== undefined &&
      (long ? price <= p.liquidationPrice : price >= p.liquidationPrice),
  };
}

export function simulate(inputs: CalculatorInputs): CalculatorResult {
  const p = position(inputs);
  return {
    marginValue: p.value,
    notional: p.notional,
    size: p.size,
    collateral: p.collateral,
    debt: p.debt,
    liquidationPrice: p.liquidationPrice,
    now: outcomeAt(inputs, inputs.currentPrice),
    expected: outcomeAt(inputs, inputs.expectedPrice),
  };
}
