/**
 * Gas and fee policy for deployments to a live chain.
 *
 * Gas units are measured by rehearsing on a fork that runs the live chain's
 * hardfork, then cross-checked against the live chain itself. A divergence
 * means the rehearsal's rules differ from the chain's, which is how a fork
 * rehearsal once passed at 9M gas for a contract that needed 71M live.
 *
 * Fees are EIP-1559: the tip comes from recent blocks' reward percentiles with
 * a floor (an endpoint's own quote can be a few wei), the fee cap is bounded by
 * an operator ceiling, and above that ceiling the broadcast waits.
 *
 * Everything here is arithmetic on numbers already fetched, except
 * `fetchFeeHistory`, which pages `eth_feeHistory` through the caller's `send`.
 */
import assert from "node:assert/strict";
import { formatEther, formatUnits, toQuantity } from "ethers";

export const GWEI = 1_000_000_000n;
/** EIP-7825 (Osaka): no transaction may carry more gas than 2^24. */
export const EIP7825_TX_GAS_CAP = 1n << 24n;

const compare = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);
export const maxOf = (...values: bigint[]) =>
  values.reduce((a, b) => (a > b ? a : b));
export const minOf = (...values: bigint[]) =>
  values.reduce((a, b) => (a < b ? a : b));

/** Nearest-rank percentile, `p` in [0, 100]. */
export function percentile(values: readonly bigint[], p: number): bigint {
  assert.ok(values.length > 0, "Percentile of no values");
  assert.ok(p >= 0 && p <= 100, `Invalid percentile ${p}`);
  const sorted = [...values].sort(compare);
  return sorted[Math.max(1, Math.ceil((p / 100) * sorted.length)) - 1];
}

export const gwei = (wei: bigint, digits = 4) =>
  Number(formatUnits(wei, "gwei")).toFixed(digits);
export const millions = (gas: bigint) => `${(Number(gas) / 1e6).toFixed(2)}M`;

// ---------------------------------------------------------------------------
// Fee history

export type FeeHistory = {
  oldestBlock: number;
  newestBlock: number;
  /** One per block, oldest first. */
  baseFees: bigint[];
  /** The base fee the chain computed for the block after `newestBlock`. */
  nextBaseFee: bigint;
  /** Per block, one reward per requested percentile. */
  rewards: bigint[][];
  gasUsedRatio: number[];
  percentiles: number[];
};

export type RpcSend = (method: string, params: unknown[]) => Promise<any>;

/**
 * Reads `blocks` blocks of fee history ending at `newest`, in pages: most
 * endpoints answer at most 1024 blocks per call, and some fewer.
 */
export async function fetchFeeHistory(
  send: RpcSend,
  {
    blocks,
    percentiles,
    newest = "latest",
    pageSize = 1024,
  }: {
    blocks: number;
    percentiles: number[];
    newest?: number | "latest";
    pageSize?: number;
  },
): Promise<FeeHistory> {
  assert.ok(blocks > 0 && pageSize > 0);
  const pages: {
    oldest: number;
    base: bigint[];
    rewards: bigint[][];
    ratio: number[];
  }[] = [];
  let tag = newest === "latest" ? "latest" : toQuantity(newest);
  let remaining = blocks;
  let newestBlock: number | undefined;
  let nextBaseFee = 0n;
  while (remaining > 0) {
    const count = Math.min(pageSize, remaining);
    const page = await send("eth_feeHistory", [
      toQuantity(count),
      tag,
      percentiles,
    ]);
    const n: number = page.gasUsedRatio.length;
    if (n === 0) break;
    const oldest = Number(BigInt(page.oldestBlock));
    if (newestBlock === undefined) {
      newestBlock = oldest + n - 1;
      nextBaseFee = BigInt(page.baseFeePerGas[n]);
    } else
      assert.equal(
        oldest + n,
        pages[0].oldest,
        "Fee history pages are not contiguous",
      );
    pages.unshift({
      oldest,
      base: page.baseFeePerGas.slice(0, n).map(BigInt),
      rewards: (page.reward ?? Array.from({ length: n }, () => [])).map(
        (row: string[]) => row.map(BigInt),
      ),
      ratio: page.gasUsedRatio,
    });
    remaining -= n;
    if (oldest === 0) break;
    tag = toQuantity(oldest - 1);
  }
  assert.ok(pages.length && newestBlock !== undefined, "Empty fee history");
  return {
    oldestBlock: pages[0].oldest,
    newestBlock,
    baseFees: pages.flatMap((page) => page.base),
    nextBaseFee,
    rewards: pages.flatMap((page) => page.rewards),
    gasUsedRatio: pages.flatMap((page) => page.ratio),
    percentiles,
  };
}

// ---------------------------------------------------------------------------
// Fee policy

export type FeePolicy = {
  /** The reward percentile column (one of the requested percentiles) a tip follows. */
  tipPercentile: number;
  tipFloor: bigint;
  tipCap: bigint;
  /** Above this base fee nothing is sent; the broadcast waits. */
  maxBaseFee: bigint;
};

/**
 * The typical (median) reward at `tipPercentile` across the window, clamped to
 * [floor, cap]. Empty blocks report zero rewards; the floor covers them.
 */
export function projectTip(history: FeeHistory, policy: FeePolicy): bigint {
  assert.ok(policy.tipFloor <= policy.tipCap, "Tip floor above tip cap");
  const column = history.percentiles.indexOf(policy.tipPercentile);
  assert.ok(
    column >= 0,
    `Fee history lacks the ${policy.tipPercentile}th reward percentile`,
  );
  const observed = history.rewards
    .filter((row) => row.length > column)
    .map((row) => row[column]);
  const typical = observed.length ? percentile(observed, 50) : 0n;
  return maxOf(policy.tipFloor, minOf(policy.tipCap, typical));
}

export type FeeBounds = {
  /** True when the base fee is above the ceiling: wait instead of sending. */
  wait: boolean;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  /** The most any transaction of the run will ever offer per gas. */
  ceiling: bigint;
};

/** maxFee = min(ceiling, 2 × baseFee + tip), where ceiling = maxBaseFee + tip. */
export function feeBounds(
  baseFee: bigint,
  tip: bigint,
  maxBaseFee: bigint,
): FeeBounds {
  assert.ok(baseFee >= 0n && tip >= 0n && maxBaseFee > 0n);
  const ceiling = maxBaseFee + tip;
  return {
    wait: baseFee > maxBaseFee,
    maxPriorityFeePerGas: tip,
    maxFeePerGas: minOf(ceiling, 2n * baseFee + tip),
    ceiling,
  };
}

export type ForecastRow = {
  id: string;
  gas: bigint;
  limit: bigint;
  p50Wei: bigint;
  p90Wei: bigint;
  worstWei: bigint;
};

export type Forecast = {
  window: { oldestBlock: number; newestBlock: number; blocks: number };
  baseFee: { p50: bigint; p90: bigint; next: bigint; max: bigint };
  tip: bigint;
  ceiling: bigint;
  rows: ForecastRow[];
  total: {
    gas: bigint;
    limit: bigint;
    p50Wei: bigint;
    p90Wei: bigint;
    worstWei: bigint;
  };
  ethUsd?: number;
};

/**
 * Cost per step: gas units × (projected base fee + tip) at the window's p50 and
 * p90, and the worst case, gas limit × ceiling, which is what the run reserves.
 */
export function forecastCost(
  steps: { id: string; gas: bigint; limit: bigint }[],
  history: FeeHistory,
  policy: FeePolicy,
  ethUsd?: number,
): Forecast {
  const p50 = percentile(history.baseFees, 50);
  const p90 = percentile(history.baseFees, 90);
  const tip = projectTip(history, policy);
  const { ceiling } = feeBounds(p50, tip, policy.maxBaseFee);
  const rows = steps.map(({ id, gas, limit }) => {
    assert.ok(gas <= limit, `${id}: gas above its limit`);
    return {
      id,
      gas,
      limit,
      p50Wei: gas * (p50 + tip),
      p90Wei: gas * (p90 + tip),
      worstWei: limit * ceiling,
    };
  });
  const sum = (key: keyof Omit<ForecastRow, "id">) =>
    rows.reduce((total, row) => total + row[key], 0n);
  return {
    window: {
      oldestBlock: history.oldestBlock,
      newestBlock: history.newestBlock,
      blocks: history.baseFees.length,
    },
    baseFee: {
      p50,
      p90,
      next: history.nextBaseFee,
      max: percentile(history.baseFees, 100),
    },
    tip,
    ceiling,
    rows,
    total: {
      gas: sum("gas"),
      limit: sum("limit"),
      p50Wei: sum("p50Wei"),
      p90Wei: sum("p90Wei"),
      worstWei: sum("worstWei"),
    },
    ethUsd,
  };
}

export function formatCost(wei: bigint, ethUsd?: number) {
  const eth = Number(formatEther(wei));
  return ethUsd === undefined
    ? `${eth.toFixed(6)} ETH`
    : `${eth.toFixed(6)} ETH ($${(eth * ethUsd).toFixed(2)})`;
}

// ---------------------------------------------------------------------------
// Rehearsal versus live

/**
 * A problem when live gas differs from the rehearsal's by more than
 * `threshold` (0.1 = 10%), else undefined.
 */
export function checkDivergence({
  step,
  what,
  rehearsal,
  live,
  threshold,
}: {
  step: string;
  what: string;
  rehearsal: bigint;
  live: bigint;
  threshold: number;
}): string | undefined {
  assert.ok(rehearsal > 0n, `${step}: no rehearsal gas`);
  // Integer comparison: |live − rehearsal| ≤ threshold × rehearsal, in basis points.
  const difference = live > rehearsal ? live - rehearsal : rehearsal - live;
  if (
    difference * 10_000n <=
    BigInt(Math.round(threshold * 10_000)) * rehearsal
  )
    return undefined;
  const ratio = Number(live) / Number(rehearsal);
  return (
    `${step}: live ${what} ${millions(live)} vs rehearsal ${millions(rehearsal)} ` +
    `(${ratio.toFixed(2)}×, allowed ±${Math.round(threshold * 100)}%). The rehearsal ` +
    `fork does not price gas like the live chain; rehearse again with the live ` +
    `chain's hardfork before deploying.`
  );
}

// ---------------------------------------------------------------------------
// Estimate and simulation failures

/** The message an RPC error carries, through ethers' wrapping. */
export function rpcErrorMessage(error: any): string {
  return String(
    error?.info?.error?.message ??
      error?.error?.message ??
      error?.shortMessage ??
      error?.message ??
      error,
  );
}

/** Revert data, if the endpoint returned any. */
export function rpcErrorData(error: any): string | undefined {
  const data = error?.info?.error?.data ?? error?.error?.data ?? error?.data;
  return typeof data === "string" && /^0x[0-9a-f]*$/i.test(data)
    ? data
    : undefined;
}

export type GasFailure =
  | { kind: "endpoint-cap"; cap: bigint; message: string }
  | { kind: "tx-cap"; cap: bigint; message: string }
  | { kind: "block-limit"; cap: bigint; message: string }
  | { kind: "out-of-gas"; limit?: bigint; message: string }
  | { kind: "revert"; data: string; message: string }
  | { kind: "unknown"; message: string };

const CAP_PATTERNS = [
  /gas required exceeds(?: allowance)?\s*[:(]?\s*(\d+)/i,
  /exceeds (?:the )?(?:rpc )?gas ?cap(?: of)?\s*[:(]?\s*(\d+)/i,
  /gas limit (?:is )?(?:above|exceeds) (?:the )?(?:rpc )?cap\s*[:(]?\s*(\d+)/i,
];

/**
 * Classifies a failed `eth_estimateGas`, `eth_call` or simulated call.
 *
 * "gas required exceeds: N" means different things depending on N: our own
 * limit (out of gas), the chain's per-transaction cap, the block gas limit,
 * or a limit the endpoint imposes on estimates. Only the last is the
 * endpoint's fault, and it must never be reported as a revert.
 */
export function classifyGasFailure({
  step,
  message,
  data,
  requestedGas,
  gasUsed,
  txGasCap,
  blockGasLimit,
}: {
  step: string;
  message: string;
  data?: string;
  requestedGas?: bigint;
  gasUsed?: bigint;
  txGasCap?: bigint;
  blockGasLimit?: bigint;
}): GasFailure {
  for (const pattern of CAP_PATTERNS) {
    const match = message.match(pattern);
    if (!match) continue;
    const cap = BigInt(match[1]);
    if (requestedGas !== undefined && cap === requestedGas)
      return {
        kind: "out-of-gas",
        limit: cap,
        message: `${step}: ran out of gas at the ${millions(cap)} limit supplied; it needs more.`,
      };
    if (txGasCap !== undefined && cap === txGasCap)
      return {
        kind: "tx-cap",
        cap,
        message: `${step}: needs more gas than the chain's per-transaction cap of ${cap} (EIP-7825). This step cannot be sent as one transaction.`,
      };
    if (blockGasLimit !== undefined && cap === blockGasLimit)
      return {
        kind: "block-limit",
        cap,
        message: `${step}: needs more gas than the block gas limit of ${cap}.`,
      };
    return {
      kind: "endpoint-cap",
      cap,
      message: `${step}: the endpoint caps estimates at ${cap} gas, so it cannot measure this step. This is not a revert; use a dedicated RPC (your own node or a provider without an estimate cap).`,
    };
  }
  if (/out of gas|outofgas|gas uint64 overflow/i.test(message))
    return {
      kind: "out-of-gas",
      limit: requestedGas,
      message: `${step}: ran out of gas${requestedGas === undefined ? "" : ` at the ${millions(requestedGas)} limit supplied`}.`,
    };
  if (/revert/i.test(message)) {
    const empty = !data || data === "0x";
    // A nested CREATE that runs out of gas makes Solidity revert with no data.
    // When the call consumed nearly all its gas, that is what happened.
    if (
      empty &&
      requestedGas !== undefined &&
      gasUsed !== undefined &&
      gasUsed * 100n >= requestedGas * 95n
    )
      return {
        kind: "out-of-gas",
        limit: requestedGas,
        message: `${step}: reverted with empty data after using ${millions(gasUsed)} of ${millions(requestedGas)} gas: out of gas inside a nested CREATE, not a revert.`,
      };
    return {
      kind: "revert",
      data: data ?? "0x",
      message: empty
        ? `${step}: reverted with empty data (${message}). An empty revert from a deployment is often out of gas inside a nested CREATE; compare the gas supplied with the rehearsal's.`
        : `${step}: reverted (${message}, data ${data!.slice(0, 74)}).`,
    };
  }
  return { kind: "unknown", message: `${step}: ${message}` };
}

// ---------------------------------------------------------------------------
// Per-transaction and per-block limits

/**
 * Problems with sending `gas` as one transaction: above the chain's
 * per-transaction cap (EIP-7825 on Ethereum since Osaka), or above a safe
 * fraction of the block gas limit (a transaction that fills most of a block
 * waits for a builder willing to include it).
 */
export function checkGasCaps({
  step,
  gas,
  txGasCap,
  blockGasLimit,
  blockFraction,
}: {
  step: string;
  gas: bigint;
  txGasCap?: bigint;
  blockGasLimit?: bigint;
  blockFraction: number;
}): string[] {
  const problems: string[] = [];
  if (txGasCap !== undefined && gas > txGasCap)
    problems.push(
      `${step} needs ${gas} gas, above the chain's per-transaction cap of ${txGasCap} (EIP-7825). ` +
        `It cannot be deployed as one transaction: this is a design blocker. Move work out of ` +
        `its constructor or split the contract.`,
    );
  if (blockGasLimit !== undefined) {
    const allowed = BigInt(Math.floor(Number(blockGasLimit) * blockFraction));
    if (gas > allowed)
      problems.push(
        `${step} needs ${gas} gas, above ${Math.round(blockFraction * 100)}% of the ` +
          `${blockGasLimit} block gas limit (${allowed}).`,
      );
  }
  return problems;
}

/**
 * The gas limit to send with: the largest measurement plus `headroom`
 * (0.2 = 20%). Headroom never lifts a limit above the per-transaction cap when
 * the measurement itself fits; a measurement above the cap is left above it so
 * `checkGasCaps` reports it.
 */
export function gasLimitFor(
  measurements: bigint[],
  headroom: number,
  txGasCap?: bigint,
): bigint {
  assert.ok(measurements.length && headroom >= 0);
  const base = maxOf(...measurements);
  const limit = base + (base * BigInt(Math.round(headroom * 10_000))) / 10_000n;
  return txGasCap !== undefined && base <= txGasCap && limit > txGasCap
    ? txGasCap
    : limit;
}
