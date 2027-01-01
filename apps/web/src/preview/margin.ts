import {
  INITIAL_MARGIN_FEE_BPS,
  marginPair,
  type MarginSide,
} from "../../../shared/margin-markets";
import {
  BPS,
  adjustmentAsset,
  risk,
  unit,
  type MarginMarket,
  type PositionDetails,
} from "../margin/quotes";
import type { MarginReview, Source } from "../margin/orders";
import { tokenUsd } from "../margin/valuation";
import type { DemoState, DemoActivity } from "./demo";
import type { TokenSymbol } from "../assets";
import type { DemoPosition } from "./demo-notes";

export const DEMO_CLOSING_BPS = BigInt(INITIAL_MARGIN_FEE_BPS);
export type DemoMargin = Pick<
  PositionDetails,
  "account" | "instrument" | "side" | "funding" | "collateral" | "debt"
> & { eModeCategory?: number; netFundingUsd?: bigint };

// The demo wallet also funds reserves without a SEAL position. Start at ten
// tokens, keep their balances separate and never add them to the shielded pool.
function walletBalance(
  market: MarginMarket,
  account: DemoState,
  symbol: string,
) {
  const reserve = market.reserves[symbol];
  return reserve.settlement
    ? account.wallet[symbol as TokenSymbol]
    : (account.marginWallet?.[reserve.address] ?? 10n * unit(market, symbol));
}

export function demoMarginSources(
  market: MarginMarket,
  account: DemoState,
  positions: DemoPosition[],
): Source[] {
  const list: Source[] = Object.keys(market.reserves).map((symbol) => ({
    id: symbol,
    symbol,
    funding: "wallet",
    balance: walletBalance(market, account, symbol),
  }));
  for (const p of positions)
    list.push({
      id: p.key,
      symbol: p.symbol,
      mode: p.mode,
      funding: "seal",
      balance: p.balance,
    });
  return list;
}

export function demoMarginPositions(
  market: MarginMarket,
  account: DemoState,
): PositionDetails[] {
  return (account.leveragedPositions ?? [])
    .filter(
      ({ instrument: { base, quote } }) =>
        market.reserves[base] && market.reserves[quote],
    )
    .map(
      ({
        account,
        funding,
        side,
        collateral,
        debt,
        instrument,
        eModeCategory,
        netFundingUsd,
      }) => ({
        account,
        funding,
        side,
        collateral,
        debt,
        instrument,
        nonce: 1n,
        netFundingUsd,
        eModeCategory: eModeCategory ?? 0,
        salt: "",
        poolFee: marginPair(market.network, side, instrument).poolFee,
        health: !debt
          ? 2n ** 256n - 1n
          : (risk(
              market,
              side,
              collateral,
              debt,
              instrument,
              eModeCategory ?? 0,
            ).health ?? 0n),
      }),
    );
}

export async function demoProceeds(
  market: MarginMarket,
  position: PositionDetails,
  poolFee: number,
) {
  const pair = marginPair(market.network, position.side, position.instrument);
  const { debt: repay, collateral: withdraw } = position;
  const premium = pair.stake ? 0n : (repay * market.premium + BPS - 1n) / BPS;
  return (
    withdraw -
    (withdraw * DEMO_CLOSING_BPS) / BPS -
    (repay
      ? await market.cost(pair.collateral, pair.debt, repay + premium, poolFee)
      : 0n)
  );
}

export function applyDemoMargin(
  market: MarginMarket,
  account: DemoState,
  review: MarginReview,
  proceeds: bigint,
  id: string,
  time: number,
  gasUsdc = 0n,
): DemoState {
  const { balances, wallet, pool } = account;
  const next = {
    ...account,
    balances: { ...balances },
    wallet: { ...wallet },
    pool: { ...pool },
    idleBalances: { ...account.idleBalances },
    leveragedPositions: [...(account.leveragedPositions ?? [])],
  };
  function changeWallet(token: string, amount: bigint) {
    const reserve = market.reserves[token];
    if (reserve.settlement) next.wallet[token as TokenSymbol] += amount;
    else
      next.marginWallet = {
        ...account.marginWallet,
        [reserve.address]: walletBalance(market, account, token) + amount,
      };
  }
  function fund(source: Source, input: string, amount: bigint) {
    const { funding } = source;
    const token = source.symbol as TokenSymbol;
    const idle = account.idleBalances?.[token] ?? 0n;
    if (token !== input && !(token === "ETH" && input === "WETH"))
      throw new Error("Wrong funding asset.");
    const available =
      funding === "wallet"
        ? walletBalance(market, account, token)
        : source.mode === "idle"
          ? idle
          : balances[token] - idle;
    if (amount <= 0n || amount > available)
      throw new Error("Insufficient balance.");
    if (funding === "seal") {
      next.balances[token] -= amount;
      next.pool[token] -= amount;
      if (source.mode === "idle") next.idleBalances[token] = idle - amount;
    } else changeWallet(token, -amount);
  }
  let activity: DemoActivity;
  if (review.kind === "open") {
    const { source, quote } = review;
    const { funding } = source;
    const token = source.symbol;
    const amount = quote.order.margin;
    const side: MarginSide = quote.side;
    const input = marginPair(market.network, side, quote.instrument).input;
    fund(source, input, amount);
    if (gasUsdc < 0n || next.wallet.USDC < gasUsdc)
      throw new Error("Insufficient wallet USDC for gas.");
    next.wallet.USDC -= gasUsdc;
    next.leveragedPositions.push({
      account: id,
      instrument: quote.instrument,
      eModeCategory: quote.order.eModeCategory,
      netFundingUsd: tokenUsd(amount, market.reserves[input]),
      funding,
      side,
      collateral: quote.collateral,
      debt: quote.debt,
    });
    activity = {
      id,
      token,
      amount,
      time,
      kind: "margin-open",
      decimals: market.reserves[input].decimals,
    };
  } else {
    const { position, order } = review;
    const held = next.leveragedPositions.find(
      (p) => p.account === position.account,
    );
    if (
      !held ||
      held.collateral !== position.collateral ||
      held.debt !== position.debt ||
      held.funding !== position.funding
    )
      throw new Error("Review the position again.");
    if ("margin" in order && review.kind === "edit") {
      const { source } = review;
      if (!source || source.funding !== held.funding)
        throw new Error("Wrong funding source.");
      const input = adjustmentAsset(market, position, review.adjustment);
      const amount =
        order.operation === 2 && order.margin > held.debt
          ? held.debt
          : order.margin;
      fund(source, input, amount);
      next.leveragedPositions[next.leveragedPositions.indexOf(held)] = {
        ...held,
        debt: review.debt,
        collateral: review.collateral,
        netFundingUsd:
          held.netFundingUsd === undefined
            ? undefined
            : held.netFundingUsd + tokenUsd(amount, market.reserves[input]),
      };
      activity = {
        id,
        token: source.symbol,
        amount,
        time,
        kind: "margin-fund",
        decimals: market.reserves[input].decimals,
      };
    } else {
      if (
        !("minAssetsOut" in order) ||
        proceeds < order.minAssetsOut ||
        proceeds <= 0n
      )
        throw new Error("Review the position again.");
      const token = marginPair(market.network, held.side, held.instrument)
        .collateral as TokenSymbol;
      if (held.funding === "seal") {
        next.balances[token] += proceeds;
        next.idleBalances[token] = (next.idleBalances[token] ?? 0n) + proceeds;
        next.pool[token] += proceeds;
      } else changeWallet(token, proceeds);
      if (review.kind === "edit") {
        next.leveragedPositions[next.leveragedPositions.indexOf(held)] = {
          ...held,
          debt: review.debt,
          collateral: review.collateral,
          netFundingUsd:
            held.netFundingUsd === undefined
              ? undefined
              : held.netFundingUsd - tokenUsd(proceeds, market.reserves[token]),
        };
      } else
        next.leveragedPositions.splice(
          next.leveragedPositions.indexOf(held),
          1,
        );
      activity = {
        id,
        token,
        amount: proceeds,
        time,
        kind: review.kind === "edit" ? "margin-reduce" : "margin-close",
        decimals: market.reserves[token].decimals,
      };
    }
  }
  next.activity = [activity, ...account.activity];
  return next;
}
