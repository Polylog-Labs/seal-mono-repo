import catalog from "../../config/action-gas.json" with { type: "json" };
/** The hash-based pool's actions. A swap has no budget while the market is disabled. */
export type BenchmarkAction =
  | "deposit"
  | "approval"
  | "transfer"
  | "claim"
  | "reclaim"
  | "withdraw"
  | "convert"
  | "consolidate"
  | "swap";
if (catalog.proofScheme !== "hash-based")
  throw new Error("Gas catalog does not match the active proof system");
export const actionBenchmarks = catalog.entries as Array<
  (typeof catalog.entries)[number] & { token?: string; to?: string }
>;
export type ActionBenchmark = (typeof actionBenchmarks)[number] & {
  exact: boolean;
};
export function actionBenchmark(
  chainId: number,
  action: BenchmarkAction,
  token?: string,
  to?: string,
): ActionBenchmark | undefined {
  const rows = actionBenchmarks.filter(
    (row) => row.chainId === chainId && row.action === action,
  );
  const exact = rows.find(
    (row) => (!row.token || row.token === token) && (!row.to || row.to === to),
  );
  const reference =
    exact ??
    rows.reduce<(typeof rows)[number] | undefined>(
      (a, b) => (!a || b.gas > a.gas ? b : a),
      undefined,
    );
  if (!reference) {
    if (action === "reclaim") {
      const claim = actionBenchmark(chainId, "claim");
      return claim ? { ...claim, exact: false } : undefined;
    }
    return;
  }
  // Ethereum's calldata floor is a total, not an additional gas charge.
  const gas =
    chainId === 1
      ? Math.max(
          reference.gas,
          21000 +
            reference.calldata.zero * 10 +
            reference.calldata.nonzero * 40,
        )
      : reference.gas;
  return { ...reference, gas, exact: Boolean(exact) };
}
