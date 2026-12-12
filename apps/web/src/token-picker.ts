import { formatTokenNumber } from "./token-amount";

/** What an asset picker lists, in order, and what each held token can be used for now. */
export interface TokenPickerList<T extends string> {
  /** The tokens held, by value, largest first; then, with `all`, the rest in list order. */
  options: T[];
  /** "Available" amounts, for the held tokens only: a token with nothing shows none. */
  balances: Partial<Record<T, string>>;
  /** Where the rest of the list starts ("All tokens"): `options.length` when it has none. */
  restFrom: number;
}

/**
 * One order for every asset picker (the Transfers send card's and the swap ticket's): first the
 * tokens held, by their value in dollars (a token without a price counts as none, and ties keep the
 * list's order), each with what it can use now; then, with `all`, every other token.
 */
export function tokenPickerList<T extends string>(
  tokens: readonly T[],
  {
    held,
    available = held,
    usd,
    symbol = (token) => token,
    all = false,
    hidden = false,
  }: {
    /** The amount held, in tokens: it decides what is held and its value. */
    held: (token: T) => number;
    /** What can be used now (orders hold the rest); the amount held when not given. */
    available?: (token: T) => number;
    /** One token's price in dollars. */
    usd?: (token: T) => number | undefined;
    /** The symbol shown after an amount ("USDC" for an earning USDC). */
    symbol?: (token: T) => string;
    /** List the tokens not held too, after the held ones. */
    all?: boolean;
    /** Mask the amounts, as the eye toggle does elsewhere. */
    hidden?: boolean;
  },
): TokenPickerList<T> {
  const amount = (token: T) => {
    const value = held(token);
    return Number.isFinite(value) && value > 0 ? value : 0;
  };
  const value = (token: T) => amount(token) * (usd?.(token) ?? 0);
  const owned = tokens
    .filter((token) => amount(token) > 0)
    .sort((a, b) => value(b) - value(a));
  const rest = all ? tokens.filter((token) => amount(token) <= 0) : [];
  return {
    options: [...owned, ...rest],
    balances: Object.fromEntries(
      owned.map((token) => [
        token,
        hidden
          ? "••••"
          : `${formatTokenNumber(available(token), symbol(token), "down")} ${symbol(token)}`,
      ]),
    ) as Partial<Record<T, string>>,
    restFrom: owned.length,
  };
}
