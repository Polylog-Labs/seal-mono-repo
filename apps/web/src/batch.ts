import type { TokenSymbol, TokenState } from "./types";

export type Grouping = "combine" | "separate" | "custom";
export interface RelayQuote {
  transport?: "private-queue";
  submissionKey?: string;
  signature?: string;
  id: string;
  operation: "settle" | "transfer" | "withdraw" | "swap" | "deposit";
  swapAdapter?: string;
  depositAdapter?: string;
  chainId: string;
  pool: string;
  scope: string;
  executor: string;
  feeAsset: string;
  fee: string;
  deadline: string;
  /** The relayer's fee precommitment `Poseidon(Poseidon(5, s), Poseidon(12, s))` (decimal): a
   * fee note paid in shares is built from it and a salt the payer picks. Required (and checked)
   * wherever a fee note is paid: transfers, direct payments, settlements and collections. */
  feePrecommitment?: string;
  feeViewingPublicKey: string;
  networkCost?: {
    usdcAmount?: string;
    estimatedUsdc?: string;
    feeTokenAmount?: string;
    priceSource?: string;
    priceUpdatedAt?: number;
    executionWei: string;
    l1DataWei: string;
    operatorWei: string;
    totalWei: string;
    blockNumber: number;
    blockHash: string;
    pricing: "network-budget-plus-service";
    priceHeadroomBps: number;
    serviceMarkupBps?: number;
    serviceWei?: string;
    minimumUsdMicros?: number;
    minimumProfitWei?: string;
  };
}
export function validateRelayNetworkCost(cost: RelayQuote["networkCost"]) {
  if (!cost) return;
  if (
    [
      cost.usdcAmount,
      cost.estimatedUsdc,
      cost.feeTokenAmount,
      cost.priceSource,
      cost.priceUpdatedAt,
    ].some((value) => value !== undefined)
  ) {
    if (
      [cost.usdcAmount, cost.estimatedUsdc, cost.feeTokenAmount].some(
        (value) =>
          typeof value !== "string" || !/^[1-9][0-9]{0,77}$/.test(value),
      ) ||
      ![
        "coingecko-test-reference",
        "defillama-test-reference",
        "onchain-feeds",
      ].includes(cost.priceSource || "") ||
      !Number.isSafeInteger(cost.priceUpdatedAt) ||
      (cost.priceUpdatedAt || 0) <= 0 ||
      cost.priceUpdatedAt! > Date.now() / 1000 + 30 ||
      BigInt(cost.usdcAmount!) < BigInt(cost.estimatedUsdc!)
    )
      throw new Error("Invalid intent service USDC conversion.");
  }
  const components = [
    cost.executionWei,
    cost.l1DataWei,
    cost.operatorWei,
    cost.totalWei,
  ];
  if (
    components.some(
      (value) =>
        typeof value !== "string" ||
        !/^(0|[1-9][0-9]*)$/.test(value) ||
        value.length > 78,
    ) ||
    BigInt(cost.totalWei) <= 0n ||
    BigInt(cost.executionWei) +
      BigInt(cost.l1DataWei) +
      BigInt(cost.operatorWei) !==
      BigInt(cost.totalWei) ||
    cost.pricing !== "network-budget-plus-service" ||
    !Number.isInteger(cost.priceHeadroomBps) ||
    cost.priceHeadroomBps < 10000 ||
    cost.priceHeadroomBps > 20000 ||
    !Number.isSafeInteger(cost.blockNumber) ||
    cost.blockNumber < 0 ||
    !/^0x[\da-f]{64}$/i.test(cost.blockHash)
  )
    throw new Error("Invalid intent service network cost disclosure.");
  const markup = cost.serviceMarkupBps;
  const minimum = cost.minimumUsdMicros;
  if (
    typeof markup !== "number" ||
    !Number.isInteger(markup) ||
    markup < 0 ||
    markup > 10000 ||
    typeof minimum !== "number" ||
    !Number.isInteger(minimum) ||
    minimum < 0 ||
    minimum > 1000000 ||
    typeof cost.serviceWei !== "string" ||
    !/^(0|[1-9][0-9]*)$/.test(cost.serviceWei) ||
    cost.serviceWei.length > 78
  )
    throw new Error("Invalid execution service cost disclosure.");
  const margin = (BigInt(cost.totalWei) * BigInt(markup) + 9999n) / 10000n;
  const service = BigInt(cost.serviceWei);
  if (
    cost.minimumProfitWei !== undefined &&
    (!/^(0|[1-9][0-9]*)$/.test(cost.minimumProfitWei) ||
      cost.minimumProfitWei.length > 78 ||
      minimum !== 0)
  )
    throw new Error("Invalid intent service profit floor disclosure.");
  const profit = BigInt(cost.minimumProfitWei ?? "0");
  if (
    service < margin + profit ||
    (minimum === 0 && service !== margin + profit)
  )
    throw new Error("Invalid execution service cost disclosure.");
}
export interface BatchOptions {
  grouping?: Grouping;
  selectedIds?: string[];
  submission?: "direct" | "relayer";
  feeAsset?: TokenSymbol;
  /** A displayed quote must still be valid when the user confirms it. */
  quote?: RelayQuote;
  /** Separate reviewed fee for automatic consolidation preceding a send/swap. */
  preparationQuote?: RelayQuote;
  reviewedPlan?: { steps: readonly unknown[] };
  resumeJobId?: string;
  includeRefunds?: boolean;
}
export interface SpendableNote {
  id: string;
  kind: 1 | 2 | 3;
  token: TokenSymbol;
  commitment: bigint;
  nullifier: bigint;
  amount: bigint;
}
/** Receipt-backed display while aggregate pricing catches up with newly minted shares.
 * Never use this estimate to prepare a transaction; execution uses refreshed pool state. */
export function savedShareDisplayValue(
  state: TokenState,
  shares: bigint,
): bigint {
  if (shares < 0n || shares > state.shares) throw new RangeError("Invalid display shares");
  if (state.shares <= 0n || state.balance < 0n)
    throw new RangeError("Missing saved balance valuation");
  return (state.balance * shares) / state.shares;
}
