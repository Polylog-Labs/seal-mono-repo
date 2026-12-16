import { orderNotes, worthSplitting } from "./order-notes";

type Notes = Parameters<typeof orderNotes>[0];
type Plan = NonNullable<ReturnType<typeof orderNotes>>;

/**
 * A market fill can commit its own root. A resting order needs an already
 * committed root or a wallet to commit one, even when a relayer will split
 * the note. Name the inputs here so execution spends only what was reviewed.
 */
export function orderFunding({
  notes,
  shares,
  exposed,
  market,
  canCommit,
}: {
  notes: Notes;
  shares: bigint;
  exposed?: ReadonlySet<bigint>;
  market: boolean;
  canCommit: boolean;
}): (Plan & { route: "direct" | "split" | "hold" | "wallet" }) | undefined {
  if (!market && !canCommit) {
    // A new exact match must not hide older, spendable notes. A resplit
    // produces a new note, so it can never take this wallet-free path.
    const committed = orderNotes(
      notes.filter((note) => note.committed),
      shares,
      exposed,
    );
    if (committed && !committed.resplit)
      return {
        ...committed,
        route: worthSplitting(committed.held, shares) ? "hold" : "direct",
      };
    const plan = orderNotes(notes, shares, exposed);
    return plan && { ...plan, route: "wallet" };
  }

  const plan = orderNotes(notes, shares, exposed);
  if (!plan) return undefined;
  const split = plan.resplit || (!market && worthSplitting(plan.held, shares));
  return { ...plan, route: split ? "split" : "direct" };
}
