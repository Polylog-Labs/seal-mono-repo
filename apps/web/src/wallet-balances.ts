/** A public wallet balance as the preview shows it: no dependency on private history, prices or yield. */
export type WalletTokenBalanceState =
  | { status: "loading" }
  | { status: "ready"; balance: bigint }
  | { status: "error"; error: string };
