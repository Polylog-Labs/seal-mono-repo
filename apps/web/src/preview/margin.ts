import {
  INITIAL_MARGIN_FEE_BPS,
  marginPair,
  type MarginSide,
} from "../../../shared/margin-markets";
import {
  BPS,
  risk,
  unit,
  type MarginMarket,
  type PositionDetails,
} from "../margin/quotes";
import type { Review, Source } from "../margin/orders";
import type { DemoState, DemoActivity } from "./demo";
import type { TokenSymbol } from "../assets";
import type { DemoPosition } from "./demo-notes";

export const DEMO_CLOSING_BPS = BigInt(INITIAL_MARGIN_FEE_BPS);
export type DemoMargin = Pick<
  PositionDetails,
  "account" | "instrument" | "side" | "funding" | "collateral" | "debt"
> & { eModeCategory?: number };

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
      }) => ({
        account,
        funding,
        side,
        collateral,
        debt,
        instrument,
        nonce: 0n,
        salt: "",
        poolFee: marginPair(market.network, side, instrument).poolFee,
        health:
          risk(market, side, collateral, debt, instrument, eModeCategory ?? 0)
            .health ?? 0n,
      }),
    );
}

export async function demoProceeds(
  market: MarginMarket,
  position: PositionDetails,
  poolFee: number,
) {
  const pair = marginPair(market.network, position.side, position.instrument);
  const premium = pair.stake
    ? 0n
    : (position.debt * market.premium + BPS - 1n) / BPS;
  return (
    position.collateral -
    (position.collateral * DEMO_CLOSING_BPS) / BPS -
    (await market.cost(
      pair.collateral,
      pair.debt,
      position.debt + premium,
      poolFee,
    ))
  );
}

export function applyDemoMargin(
  market: MarginMarket,
  account: DemoState,
  review: Review,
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
  let activity: DemoActivity;
  if (review.kind === "open") {
    const { source, quote } = review;
    const { funding } = source;
    const token = source.symbol as TokenSymbol;
    const amount = quote.order.margin;
    const side: MarginSide = quote.side;
    const input = marginPair(market.network, side, quote.instrument).input;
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
    if (gasUsdc < 0n || next.wallet.USDC < gasUsdc)
      throw new Error("Insufficient wallet USDC for gas.");
    next.wallet.USDC -= gasUsdc;
    next.leveragedPositions.push({
      account: id,
      instrument: quote.instrument,
      eModeCategory: quote.order.eModeCategory,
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
    next.leveragedPositions.splice(next.leveragedPositions.indexOf(held), 1);
    activity = {
      id,
      token,
      amount: proceeds,
      time,
      kind: "margin-close",
      decimals: market.reserves[token].decimals,
    };
  }
  next.activity = [activity, ...account.activity];
  return next;
}
