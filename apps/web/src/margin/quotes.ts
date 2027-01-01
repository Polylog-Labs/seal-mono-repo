import type {
  MarginClose,
  MarginOpen,
  MarginReduce,
  MarginIncrease,
  MarginTopUp,
} from "@seal-pool/sdk/stark";
import {
  type Instrument,
  marginPair,
  type MarginDeployment,
  type MarginFunding,
  type MarginNetwork,
  type MarginSide,
  type MarginToken,
} from "../../../shared/margin-markets.ts";

export interface EfficiencyMode {
  id: number;
  ltv: bigint;
  threshold: bigint;
  collateral: bigint;
  borrowable: bigint;
}

export interface Reserve {
  /** Aave bitmap indices are reserve IDs, not indices in getReservesList(). */
  id?: number;
  isolated?: boolean;
  isolationBorrow?: boolean;
  address: string;
  decimals: number;
  /** This deployment can receive idle notes in this collateral. */
  settlement?: boolean;
  price: bigint;
  ltv: bigint;
  threshold: bigint;
  supplyRate: bigint;
  borrowRate: bigint;
  active: boolean;
  frozen: boolean;
  borrow: boolean;
  flash: boolean;
  aToken: string;
}

export interface MarketPool {
  address: string;
  fee: number;
  liquidity: bigint;
}
export interface PricePoint {
  time: number;
  close: number;
}

export interface MarginMarket {
  network: MarginNetwork;
  modes?: EfficiencyMode[];
  instrument: Instrument;
  /** Discover a direct V3 pool at the same block as the reserves. */
  tiers?: (first: string, second: string) => Promise<number[]>;
  pools?: (first: string, second: string) => Promise<MarketPool[]>;
  /** Chart prices never enter order or risk calculations. */
  history?: (
    first: string,
    second: string,
    seconds: number,
  ) => Promise<PricePoint[]>;
  reserves: Record<MarginToken, Reserve>;
  time: number;
  premium: bigint;
  /** Exact-output quotes and the stake conversion use the same block as the rates. */
  cost: (
    input: MarginToken,
    output: MarginToken,
    amount: bigint,
    fee: number,
  ) => Promise<bigint>;
  stake: (amount: bigint) => Promise<bigint>;
  /** Checks the pool exists, including the exit market for a staked loop. */
  liquid: (
    collateral: MarginToken,
    debt: MarginToken,
    fee: number,
  ) => Promise<boolean>;
}

export interface PositionDetails {
  instrument: Instrument;
  funding: MarginFunding;
  side: MarginSide;
  account: string;
  salt: string;
  nonce: bigint;
  collateral: bigint;
  debt: bigint;
  health: bigint;
  poolFee: number;
  /** The existing account keeps this Aave category on every adjustment. */
  eModeCategory?: number;
  /** Net funding less payouts, valued at the time of each action in USD (8 decimals). */
  netFundingUsd?: bigint;
}

export interface MarginPosition extends PositionDetails {
  deployment: MarginDeployment;
  opening?: { blockNumber: number; blockHash: string; transactionHash: string };
}

export const BPS = 10_000n;
export const WAD = 10n ** 18n;
export const RAY = 10n ** 27n;
const HEALTH_TARGET = (12n * WAD) / 10n;
const SLIPPAGE = 50n;
const ceil = (n: bigint, denom: bigint) => (n + denom - 1n) / denom;
const up = (amount: bigint, bps: bigint) => ceil(amount * (BPS + bps), BPS);
export const unit = (market: MarginMarket, symbol: MarginToken) =>
  10n ** BigInt(market.reserves[symbol].decimals);

/** Aave oracle value expressed in the other asset's smallest units. */
export function convert(
  market: MarginMarket,
  amount: bigint,
  from: MarginToken,
  to: MarginToken,
) {
  return ceil(
    amount * market.reserves[from].price * unit(market, to),
    market.reserves[to].price * unit(market, from),
  );
}

/** Use only categories that permit both sides of this one-pair account.
 * Ignore the category's zero-LTV assets even when also in its collateral bitmap. */
export function collateralTerms(
  market: MarginMarket,
  side: MarginSide,
  instrument = market.instrument,
  category?: number,
) {
  const pair = marginPair(market.network, side, instrument);
  const c = market.reserves[pair.collateral],
    d = market.reserves[pair.debt];
  let selected = { id: 0, ltv: c.ltv, threshold: c.threshold };
  if (c.id === undefined || d.id === undefined || category === 0)
    return selected;
  for (const mode of market.modes ?? []) {
    if (
      !(mode.collateral & (1n << BigInt(c.id))) ||
      !(mode.borrowable & (1n << BigInt(d.id)))
    )
      continue;
    if (
      category !== undefined
        ? mode.id === category
        : mode.ltv >= selected.ltv &&
          mode.threshold >= selected.threshold &&
          (mode.ltv > selected.ltv || mode.threshold > selected.threshold)
    )
      selected = { id: mode.id, ltv: mode.ltv, threshold: mode.threshold };
  }
  return selected;
}

/** An indicative slider scale. Typed values aren't clipped to this estimate.
 * LTV = borrowed / (margin + borrowed). Short sizes exclude the margin. */
export function leverageScale(
  market: MarginMarket,
  side: MarginSide,
  category?: number,
) {
  const { ltv } = collateralTerms(market, side, market.instrument, category);
  if (!ltv || ltv >= BPS) return 300;
  const { stake } = marginPair(market.network, side, market.instrument);
  // Account for the same buffers as openingLimits. This only sets the scale,
  // since pool prices, liquidity and rounding depend on the actual amount.
  const share = stake ? (BPS - SLIPPAGE) * ltv : BPS * ltv;
  const total = stake ? BPS * BPS : (BPS + SLIPPAGE) * (BPS + market.premium);
  return Math.max(
    300,
    Number((100n * (side === "short" ? share : total)) / (total - share)),
  );
}

export function openProblem(market: MarginMarket, side: MarginSide) {
  const pair = marginPair(market.network, side, market.instrument);
  const c = market.reserves[pair.collateral];
  const d = market.reserves[pair.debt];
  if (
    !c ||
    !d ||
    pair.collateral === pair.debt ||
    !c.price ||
    !d.price ||
    !c.active ||
    !d.active ||
    c.frozen ||
    d.frozen ||
    !d.borrow ||
    !d.flash ||
    (!pair.stake && !c.flash) ||
    (c.isolated && !d.isolationBorrow)
  )
    return "unavailable";
  const { ltv, threshold } = collateralTerms(market, side);
  const multiple = side === "short" ? 2n : 11n;
  if (ltv * multiple < BPS || threshold * multiple <= BPS) return "collateral";
  return undefined;
}

/** Values use token base units. Floating point is for display only. */
export function risk(
  market: MarginMarket,
  side: MarginSide,
  collateral: bigint,
  debt: bigint,
  instrument = market.instrument,
  category?: number,
) {
  const pair = marginPair(market.network, side, instrument);
  const c = market.reserves[pair.collateral];
  const d = market.reserves[pair.debt];
  const { ltv, threshold } = collateralTerms(
    market,
    side,
    instrument,
    category,
  );
  const value = collateral * c.price * unit(market, pair.debt);
  const owed = debt * d.price * unit(market, pair.collateral);
  const health =
    owed > 0n ? (value * threshold * WAD) / (owed * BPS) : undefined;
  const price =
    side === "short"
      ? Number(d.price) / Number(c.price)
      : Number(c.price) / Number(d.price);
  const factor =
    health === undefined ? undefined : Number(health) / Number(WAD);
  const liquidation = !factor
    ? undefined
    : side === "short"
      ? price * factor
      : price / factor;
  return { health, liquidation, price, withinLtv: owed * BPS <= value * ltv };
}

/** Estimated annual carry on the amount put in. The staking rate is the latest
 * L1 stETH share rate change, annualized. Borrowing and supply are the current variable Aave rates. */
export function netApr(
  market: MarginMarket,
  quote: Exposure,
  stakingApr: number,
) {
  const pair = marginPair(market.network, quote.side, quote.instrument);
  const c = market.reserves[pair.collateral];
  const d = market.reserves[pair.debt];
  const supplied =
    (Number(quote.collateral) / Number(unit(market, pair.collateral))) *
    Number(c.price);
  const owed =
    (Number(quote.debt) / Number(unit(market, pair.debt))) * Number(d.price);
  const margin =
    (Number(quote.margin) / Number(unit(market, pair.input))) *
    Number(market.reserves[pair.input].price);
  return (
    (supplied *
      (Number(c.supplyRate) / Number(RAY) +
        (quote.side === "loop" ? stakingApr : 0)) -
      (owed * Number(d.borrowRate)) / Number(RAY)) /
    margin
  );
}

export interface Exposure {
  instrument: Instrument;
  side: MarginSide;
  margin: bigint;
  collateral: bigint;
  debt: bigint;
}

export interface OpenQuote extends Exposure {
  leverage: number;
  order: MarginOpen;
}

function leverageAmount(side: MarginSide, margin: bigint, hundredths: number) {
  // A short sells the full notional. A long already owns its margin.
  return (
    (margin * BigInt(side === "short" ? hundredths : hundredths - 100)) / 100n
  );
}

/** Keep the display moving while a new exact quote is in flight. Scale the
 * last observed price for this pair. A projection never includes an order. */
export function projectExposure(
  market: MarginMarket,
  side: MarginSide,
  margin: bigint,
  hundredths: number,
  last?: OpenQuote,
): Exposure {
  const pair = marginPair(market.network, side, market.instrument);
  const extra = leverageAmount(side, margin, hundredths);
  const total = margin + extra;
  const sample =
    last?.side === side &&
    last.instrument.base === pair.base &&
    last.instrument.quote === pair.quote &&
    last.order.collateral === market.reserves[pair.collateral].address &&
    last.order.debt === market.reserves[pair.debt].address
      ? last
      : undefined;
  const collateral = !pair.stake
    ? total
    : sample
      ? (total * sample.collateral) / (sample.margin + sample.order.flashAmount)
      : convert(market, total, pair.input, pair.collateral);
  const debt = pair.stake
    ? extra
    : sample
      ? ceil(extra * sample.debt, sample.order.flashAmount)
      : convert(market, up(extra, market.premium), pair.collateral, pair.debt);
  return {
    side,
    margin,
    collateral,
    debt,
    instrument: { base: pair.base, quote: pair.quote },
  };
}

/** Both margin adapters require a direct V3 pool. A missing fee tier must not
 * disable the others. For staking, the pool is used only on the way out. */
async function bestSwap(
  market: MarginMarket,
  from: string,
  to: string,
  amount: bigint,
  preferred: number,
  stake = false,
) {
  const fees = market.tiers ? await market.tiers(from, to) : [preferred];
  const routes = await Promise.allSettled(
    fees.map(async (fee) => {
      if (!market.tiers && !(await market.liquid(from, to, fee)))
        throw new Error("No direct pool.");
      // Confirm the reverse swap can cover at least the initial WETH loan.
      const input = stake
        ? await market.cost(to, from, amount, fee)
        : await market.cost(from, to, amount, fee);
      return { input, fee };
    }),
  );
  const best = routes
    .flatMap((r) =>
      r.status === "fulfilled" && r.value.input > 0n ? [r.value] : [],
    )
    .sort((a, b) => (a.input < b.input ? -1 : a.input > b.input ? 1 : 0))[0];
  if (!best) throw new Error("No liquid market for this position.");
  return best;
}

/** The ticket and the exact quote must agree on the worst-case limits.
 * Checking the projection during a drag keeps warnings from blinking off
 * while the next network quote is pending. */
export function openingLimits(
  market: MarginMarket,
  exposure: Exposure,
  existing?: PositionDetails,
) {
  const { side, collateral, debt, instrument } = exposure;
  const { stake } = marginPair(market.network, side, instrument);
  const minimum = stake ? (collateral * (BPS - SLIPPAGE)) / BPS : collateral;
  const maxDebt = stake ? debt + 2n : up(debt, SLIPPAGE);
  const worst = risk(
    market,
    side,
    minimum + (existing?.collateral ?? 0n),
    maxDebt + (existing ? debtLimit(existing.debt) : 0n),
    instrument,
    existing?.eModeCategory,
  );
  // Keep the usual protection at 1.20. If the user deliberately chooses
  // higher leverage, bind the order to the reviewed worst case instead.
  const minHealthFactor =
    worst.health && worst.health > HEALTH_TARGET
      ? HEALTH_TARGET
      : (worst.health ?? 0n);
  const allowed = minimum > 0n && worst.withinLtv && minHealthFactor > WAD;
  return { minimum, maxDebt, allowed, minHealthFactor };
}

export async function quoteOpen(
  market: MarginMarket,
  side: MarginSide,
  margin: bigint,
  hundredths: number,
): Promise<OpenQuote> {
  if (openProblem(market, side))
    throw new Error("This Aave market cannot open new positions.");
  if (
    margin <= 0n ||
    !Number.isSafeInteger(hundredths) ||
    hundredths < (side === "short" ? 100 : 110)
  )
    throw new Error("Check the margin and leverage.");
  const flashAmount = leverageAmount(side, margin, hundredths);
  return quoteBorrow(market, side, margin, hundredths, flashAmount);
}

async function quoteBorrow(
  market: MarginMarket,
  side: MarginSide,
  margin: bigint,
  hundredths: number,
  flashAmount: bigint,
  existing?: PositionDetails,
): Promise<OpenQuote> {
  const pair = marginPair(market.network, side, market.instrument);
  if (!flashAmount) throw new Error("Increase the margin amount.");
  const total = margin + flashAmount;
  const maxFlashFee = pair.stake ? 0n : ceil(flashAmount * market.premium, BPS);
  const [collateral, route] = await Promise.all([
    pair.stake ? market.stake(total) : total,
    bestSwap(
      market,
      pair.debt,
      pair.collateral,
      flashAmount + maxFlashFee,
      pair.poolFee,
      pair.stake,
    ),
  ]);
  const debt = pair.stake ? flashAmount : route.input;
  if (collateral <= 0n || debt <= 0n)
    throw new Error("No liquid market for this position.");
  const exposure = {
    side,
    margin,
    collateral,
    debt,
    instrument: { base: pair.base, quote: pair.quote },
  };
  const { minimum, maxDebt, allowed, minHealthFactor } = openingLimits(
    market,
    exposure,
    existing,
  );
  if (!allowed)
    throw new Error("This exceeds Aave’s borrowing limit. Lower leverage.");
  return {
    ...exposure,
    leverage: hundredths,
    order: {
      operation: pair.stake ? 7 : 0,
      collateral: market.reserves[pair.collateral].address,
      debt: market.reserves[pair.debt].address,
      poolFee: route.fee,
      margin,
      flashAmount,
      maxFlashFee,
      maxDebt,
      maxSwapInput: pair.stake ? 0n : maxDebt,
      minAssetsOut: pair.stake ? minimum : 0n,
      minHealthFactor,
      eModeCategory: existing ? 0 : collateralTerms(market, side).id,
      deadline: market.time + 300,
    },
  };
}

export const debtLimit = (debt: bigint) => (debt ? up(debt, 1n) + 2n : 0n);

export async function quoteClose(
  market: MarginMarket,
  position: PositionDetails,
  closingBps: bigint,
): Promise<MarginClose> {
  const pair = marginPair(market.network, position.side, position.instrument);
  // Debt accrues between review and mining. CLOSE also flash-borrows two
  // extra units to cover Aave's debt rounding. UNLOOP uses a flash swap.
  const maxDebt = debtLimit(position.debt);
  const maxFlashFee =
    maxDebt && !pair.stake ? ceil((maxDebt + 2n) * market.premium, BPS) : 0n;
  const route = maxDebt
    ? await bestSwap(
        market,
        pair.collateral,
        pair.debt,
        maxDebt + maxFlashFee,
        position.poolFee,
      )
    : { fee: position.poolFee, input: 0n };
  const maxSwapInput = up(route.input, SLIPPAGE);
  // The protocol charges on gross collateral withdrawn before the swap.
  const maxProtocolFee = ceil(up(position.collateral, 1n) * closingBps, BPS);
  const minAssetsOut = position.collateral - maxSwapInput - maxProtocolFee;
  if (minAssetsOut <= 0n)
    throw new Error("The collateral cannot cover this exit.");
  return {
    operation: pair.stake ? 8 : 4,
    collateral: market.reserves[pair.collateral].address,
    debt: market.reserves[pair.debt].address,
    poolFee: route.fee,
    salt: position.salt,
    nonce: position.nonce,
    account: position.account,
    maxDebt,
    maxFlashFee,
    maxSwapInput,
    maxProtocolFee,
    minAssetsOut,
    deadline: market.time + 300,
  };
}

export type Adjustment = "add" | "repay" | "increase" | "reduce";
export type AdjustmentOrder = MarginTopUp | MarginIncrease | MarginReduce;
export type AdjustmentQuote = {
  order: AdjustmentOrder;
  collateral: bigint;
  debt: bigint;
  /** Estimated net collateral returned after a partial exit at the quoted price. */
  proceeds?: bigint;
};

/** The amount field for a reduction is debt to retire using collateral. */
export function adjustmentAsset(
  market: MarginMarket,
  p: PositionDetails,
  kind: Adjustment,
) {
  const pair = marginPair(market.network, p.side, p.instrument);
  if (kind === "increase") return pair.input;
  return kind === "add" ? pair.collateral : pair.debt;
}

/** A target is for the combined position, not just for the new contribution.
 * A short's displayed notional is the debt. Longs include the initial equity. */
export async function quoteAdjustment(
  snapshot: MarginMarket,
  position: PositionDetails,
  kind: Adjustment,
  amount: bigint,
  closingBps: bigint,
  leverage?: number,
): Promise<AdjustmentQuote> {
  const {
    account,
    salt,
    nonce,
    side,
    instrument,
    collateral,
    debt,
    eModeCategory,
  } = position;
  const market = { ...snapshot, instrument };
  const pair = marginPair(market.network, side, instrument);
  const c = market.reserves[pair.collateral],
    d = market.reserves[pair.debt];
  const base = {
    account,
    nonce,
    salt,
    collateral: c.address,
    debt: d.address,
    deadline: market.time + 300,
    poolFee: position.poolFee,
  };
  if (
    amount <= 0n ||
    !c.price ||
    !d.price ||
    !collateral ||
    !c.active ||
    !d.active
  )
    throw new Error("Check the amount and market.");
  if (kind === "add" || kind === "repay") {
    const add = kind === "add";
    if (add ? c.frozen : amount > debtLimit(debt))
      throw new Error("Check the amount and market.");
    return {
      order: { ...base, operation: add ? 1 : 2, margin: amount },
      collateral: add ? collateral + amount : collateral,
      debt: add ? debt : amount >= debt ? 0n : debt - amount,
    };
  }
  // An existing clone cannot silently adopt a more favorable category.
  if (
    eModeCategory === undefined ||
    collateralTerms(market, side, instrument, eModeCategory).id !==
      eModeCategory
  )
    throw new Error("Could not verify the position’s Aave settings.");
  if (kind === "increase") {
    if (
      openProblem(market, side) ||
      !leverage ||
      !Number.isSafeInteger(leverage) ||
      leverage <= (side === "short" ? 0 : 100)
    )
      throw new Error("Check the margin and leverage.");
    // Stake loops borrow in the same units as their WETH input. Other
    // positions flash-borrow collateral and swap new debt to cover it.
    const owed = pair.stake
      ? debt
      : convert(market, debt, pair.debt, pair.collateral);
    const supplied = pair.stake
      ? convert(market, collateral, pair.collateral, pair.debt)
      : collateral;
    const equity = supplied + amount - owed;
    const extra = leverageAmount(side, equity, leverage) - owed;
    if (equity <= 0n || extra <= 0n || extra * supplied <= amount * owed)
      throw new Error("Choose a higher target leverage.");
    const q = await quoteBorrow(
      market,
      side,
      amount,
      leverage,
      extra,
      position,
    );
    if (q.debt * collateral <= q.collateral * debt)
      throw new Error("Choose a higher target leverage.");
    return {
      order: { ...q.order, account, salt, nonce, eModeCategory: 0 },
      collateral: collateral + q.collateral,
      debt: debt + q.debt,
    };
  }
  if (
    kind !== "reduce" ||
    amount >= debt ||
    (!pair.stake && !d.flash) ||
    closingBps < 0n ||
    closingBps >= BPS
  )
    throw new Error("Check the amount and market.");
  const maxDebt = debtLimit(debt);
  const maxFlashFee = pair.stake ? 0n : ceil(amount * market.premium, BPS);
  const route = await bestSwap(
    market,
    pair.collateral,
    pair.debt,
    amount + maxFlashFee,
    position.poolFee,
  );
  const maxSwapInput = up(route.input, SLIPPAGE);
  // Withdraw only enough to cover the capped swap, the fee on the gross
  // withdrawal, and a positive settlement for either adapter.
  const withdrawAmount = ceil((maxSwapInput + 1n) * BPS, BPS - closingBps);
  const maxProtocolFee = ceil(withdrawAmount * closingBps, BPS);
  const minAssetsOut = withdrawAmount - maxProtocolFee - maxSwapInput;
  const remaining = collateral - withdrawAmount;
  const worst = risk(
    market,
    side,
    remaining,
    maxDebt - amount,
    instrument,
    eModeCategory,
  );
  if (
    remaining <= 0n ||
    !worst.health ||
    worst.health <= WAD ||
    remaining * debt <= (debt - amount) * collateral
  )
    throw new Error("This amount would not safely reduce leverage.");
  return {
    order: {
      ...base,
      operation: pair.stake ? 8 : 3,
      poolFee: route.fee,
      flashAmount: amount,
      withdrawAmount,
      maxDebt,
      maxFlashFee,
      maxSwapInput,
      maxProtocolFee,
      minAssetsOut,
      minHealthFactor:
        worst.health > HEALTH_TARGET ? HEALTH_TARGET : worst.health,
    },
    collateral: remaining,
    debt: debt - amount,
    proceeds:
      withdrawAmount - route.input - (withdrawAmount * closingBps) / BPS,
  };
}
