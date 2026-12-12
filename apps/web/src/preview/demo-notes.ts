import { ASSETS } from "../assets";
import { positionNotes, type PositionNotes } from "../combine-notes";
import type { DemoState } from "./demo";
import type { DemoTokenSymbol } from "./markets";

// Sandbox display values only. Never import into live account accounting.

/**
 * The sandbox's notes. As in the app (combine-notes.ts), each balance is held as notes, like bills:
 * here an asset's idle part and its Aave part are each a position with its own notes.
 *
 * Notes follow the balances (`followDemoNotes`, on every change the sandbox saves): a position that
 * grows gains a note for the difference, as a deposit, a payment or a swap in does; one that
 * shrinks spends its largest notes until they cover the difference and keeps the change as one
 * note, as a send, swap or withdrawal does. Combining merges a position's notes into one.
 */
export type DemoNoteMode = "idle" | "aave";
export type DemoPositionKey = `${DemoTokenSymbol}:${DemoNoteMode}`;
/** Each position's notes, in its asset's units. */
export type DemoNotes = Partial<Record<DemoPositionKey, bigint[]>>;

export interface DemoPosition {
  key: DemoPositionKey;
  /** A number, as the app's position ids are. */
  id: string;
  symbol: DemoTokenSymbol;
  mode: DemoNoteMode;
  decimals: number;
  balance: bigint;
}

/** The sandbox's positions: each asset's idle part, and its Aave part where it can earn. */
export function demoPositions(
  state: Pick<DemoState, "balances" | "idleBalances">,
  tokens: readonly { symbol: DemoTokenSymbol; mode?: string }[],
): DemoPosition[] {
  return tokens
    .flatMap(({ symbol, mode }) => {
      const total = state.balances[symbol];
      const idle =
        mode === "aave" ? (state.idleBalances?.[symbol] ?? 0n) : total;
      const parts: [DemoNoteMode, bigint][] =
        mode === "aave"
          ? [
              ["idle", idle],
              ["aave", total - idle],
            ]
          : [["idle", idle]];
      return parts.map(([part, balance]) => ({
        key: `${symbol}:${part}` as DemoPositionKey,
        symbol,
        mode: part,
        decimals: ASSETS[symbol].decimals,
        balance,
      }));
    })
    .map((position, index) => ({ ...position, id: String(index + 1) }));
}

const largestFirst = (a: bigint, b: bigint) => (a > b ? -1 : a < b ? 1 : 0);

/** Notes that add up to each position's balance, changed as the app's actions change them. */
export function followDemoNotes(
  notes: DemoNotes,
  positions: readonly DemoPosition[],
): DemoNotes {
  const next: DemoNotes = {};
  for (const { key, balance } of positions) {
    let own = [...(notes[key] ?? [])].sort(largestFirst);
    const held = own.reduce((sum, note) => sum + note, 0n);
    if (balance > held) own.push(balance - held);
    else if (balance < held) {
      const spend = held - balance;
      let spent = 0n;
      const kept: bigint[] = [];
      for (const note of own)
        if (spent < spend) spent += note;
        else kept.push(note);
      own = spent > spend ? [...kept, spent - spend] : kept;
    }
    own = own.filter((note) => note > 0n).sort(largestFirst);
    if (own.length) next[key] = own;
  }
  return next;
}

/** One position's notes merged into one. */
export function combineDemoNotes(
  notes: DemoNotes,
  key: DemoPositionKey,
): DemoNotes {
  const own = notes[key] ?? [];
  return own.length > 1
    ? { ...notes, [key]: [own.reduce((sum, note) => sum + note, 0n)] }
    : notes;
}

/** The notes card's rows, with the app's own verdict on when combining helps. */
export function demoNoteRows(
  notes: DemoNotes,
  positions: readonly DemoPosition[],
): PositionNotes[] {
  let leaf = 0n;
  const owned = positions.flatMap((position) =>
    (notes[position.key] ?? []).map((value) => ({
      asset: BigInt(position.id),
      value,
      leaf: ++leaf,
    })),
  );
  // A demo note's value is in its asset: one share is one unit.
  const balances = Object.fromEntries(
    positions.map((p) => [p.id, { shares: p.balance, assets: p.balance }]),
  );
  return positionNotes(positions, owned, balances, new Set());
}
