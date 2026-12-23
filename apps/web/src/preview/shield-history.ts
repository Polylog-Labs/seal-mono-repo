import type { TokenSymbol } from "../assets";
import type { PoolEvent } from "../shield-guidance";
import type { DemoState } from "./demo";
import { demoUnits } from "./markets";

const SLOT = 25 * 60_000;
const WEEK = 7 * 86_400_000;
const SIZES: Partial<Record<TokenSymbol, number[]>> = {
  USDC: [100, 250, 500, 500, 1000, 1000, 1000, 2500, 5000, 10000],
  USDT: [100, 500, 1000, 1000, 2500, 5000],
  DAI: [100, 500, 1000, 2500],
  ETH: [0.5, 1, 1, 2, 5],
  WETH: [0.5, 1, 1, 2, 5],
  WBTC: [0.05, 0.1, 0.1, 0.25],
  wstETH: [0.5, 1, 2],
};

function random(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

/**
 * Example public pool activity for the sandbox. Each 25-minute slot always
 * produces the same events, so the history stays stable and keeps growing as
 * time passes. The account's own deposits and withdrawals are added and marked.
 */
export function demoPoolHistory(
  account: DemoState,
  symbols: readonly TokenSymbol[],
  now: number,
): PoolEvent[] {
  const assets = symbols.filter((symbol) => SIZES[symbol]);
  const events: PoolEvent[] = [];
  if (assets.length)
    for (
      let slot = Math.floor((now - WEEK) / SLOT);
      slot <= Math.floor(now / SLOT);
      slot++
    ) {
      const next = random(slot * 2654435761);
      const count = next() < 0.75 ? (next() < 0.35 ? 2 : 1) : 0;
      for (let index = 0; index < count; index++) {
        const time = slot * SLOT + Math.floor(next() * SLOT);
        if (time > now) continue;
        const symbol = assets[Math.floor(next() * assets.length)];
        const sizes = SIZES[symbol]!;
        const roll = next();
        const kind =
          roll < 0.42 ? "deposit" : roll < 0.7 ? "withdraw" : "action";
        events.push(
          kind === "action"
            ? { id: `demo-${slot}-${index}`, kind, time }
            : {
                id: `demo-${slot}-${index}`,
                kind,
                symbol,
                amount: sizes[Math.floor(next() * sizes.length)],
                time,
              },
        );
      }
    }
  for (const entry of account.activity) {
    if (entry.decimals !== undefined || !symbols.includes(entry.token))
      continue;
    if (entry.kind === "deposit" || entry.kind === "withdraw")
      events.push({
        id: `mine-${entry.id}`,
        kind: entry.kind,
        symbol: entry.token,
        amount: demoUnits(entry.amount, entry.token),
        time: entry.time,
        mine: true,
      });
    else if (entry.kind === "swap" || entry.kind === "send")
      events.push({
        id: `mine-${entry.id}`,
        kind: "action",
        time: entry.time,
        mine: true,
      });
  }
  return events.sort((a, b) => b.time - a.time);
}
