import { en } from "../../../shared/i18n/core";
import { Interface } from "ethers";
import type { Feed } from "../onchain-prices";
import ethereumOracles from "../../../../config/relay-oracles.ethereum.json";
import hashBasedGas from "../../../../config/measured-gas.json" with { type: "json" };
import type { Config } from "../types";

/** Price the measured SealPool transactions with current public network fees. */

export interface Measurement {
  id: string;
  label: string;
  action: string;
  operation: string | null;
  notes: number;
  relayed: boolean;
  method: string;
  profile: string | null;
  /** Gas used by the receipt or receipt group for this action. */
  gas: number;
  samples: number[];
  calldata: { bytes: number; zero: number; nonzero: number };
  tree: { leaves: number; depth: number; notesWritten: number };
}
export interface MeasuredGas {
  version: 1;
  measuredAt: string;
  chain: { hardfork: string };
  claimBatch: number;
  sources: { digest: string; files: Record<string, string> };
  measurements: Measurement[];
}

/**
 * Project the fork receipts into the Gas Station table. Each two-note spend uses
 * the same receipt for its network cost and its relayed price before allowances.
 * Conversion fees come out of the payout. A claim is a one-note transfer.
 */
export function hashBasedMeasurements(
  data: typeof hashBasedGas = hashBasedGas,
): MeasuredGas {
  const measured = new Map(data.measurements.map((m) => [m.id, m]));
  const as = (id: string, from: string): Measurement[] => {
    const m = measured.get(from);
    if (!m) return [];
    return [
      {
        id,
        label: m.label,
        action: m.action,
        operation: "operation" in m ? (m.operation ?? null) : null,
        notes: m.notes,
        relayed: m.relayed,
        method: m.method,
        profile: null,
        gas: m.gas,
        samples: [m.gas],
        // The zero bytes are not recorded: count every byte as nonzero, the dearer L1 data fee.
        calldata: { bytes: m.calldataBytes, zero: 0, nonzero: m.calldataBytes },
        tree: { leaves: 0, depth: SEAL_TREE_DEPTH, notesWritten: 0 },
      },
    ];
  };
  return {
    version: 1,
    measuredAt: data.measuredAt,
    chain: { hardfork: data.chain.hardfork },
    claimBatch: data.claimBatch,
    sources: data.sources,
    measurements: [
      ...as("deposit-idle", "deposit-idle"),
      ...as("transfer-1", "transfer-1-relayed"),
      ...as("transfer-2", "transfer-2-relayed"),
      ...as("transfer-1-relayed", "transfer-1-relayed"),
      ...as("transfer-2-relayed", "transfer-2-relayed"),
      ...as("claim-1", "transfer-1-relayed"),
      ...as("claim-1-relayed", "transfer-1-relayed"),
      ...as("claim-2", "transfer-2-relayed"),
      ...as("claim-2-relayed", "transfer-2-relayed"),
      ...as("withdraw-2", "withdraw-2-relayed"),
      ...as("withdraw-2-relayed", "withdraw-2-relayed"),
      ...as("convert-idle-aave-2", "convert-idle-aave-2-relayed"),
      ...as("convert-idle-aave-2-relayed", "convert-idle-aave-2-relayed"),
      ...as("convert-aave-idle-2", "convert-aave-idle-2-relayed"),
      ...as("convert-aave-idle-2-relayed", "convert-aave-idle-2-relayed"),
      ...as("consolidate-8", "consolidate-8"),
    ],
  };
}
/** The SealPool's note tree depth (`SealPool.TREE_DEPTH`). */
const SEAL_TREE_DEPTH = 32;

export const MEASURED = hashBasedMeasurements();

/** Gas moves slowly enough for an estimate page: every two minutes, and Base's public RPC is not hammered. */
export const GAS_STATION_POLL_MS = 120_000;
/** The relayer's markup over the gas it pays, used only when it does not advertise its own. */
export const DEFAULT_RELAYER_MARKUP_BPS = 1000;
/** Base's GasPriceOracle predeploy: the L1 data fee and the operator fee of a transaction. */
export const BASE_GAS_PRICE_ORACLE =
  "0x420000000000000000000000000000000000000F";
export const PUBLIC_RPC = {
  ethereum: "https://ethereum-rpc.publicnode.com",
  base: "https://mainnet.base.org",
} as const;
export const CHAIN_IDS = { ethereum: 1, base: 8453 } as const;
export type Chain = keyof typeof CHAIN_IDS;
/** A fee read older than this is treated as unavailable, never shown as current. */
const MAX_BLOCK_AGE_SECONDS = 300;

export function measurement(id: string, data: MeasuredGas = MEASURED) {
  const found = data.measurements.find((m) => m.id === id);
  if (!found) throw new Error(`SealPool has no measured gas for ${id}`);
  return found;
}

/** A relayer submits this transaction and charges for it; `claim` when it is paid by a fee note. */
export interface RelayPath {
  operation: string;
  gas: Measurement;
  claim: boolean;
}
export interface GasRow {
  id: string;
  label: string;
  detail?: string;
  /** Priced in the Ethereum and Base columns: the two-note form where there is one. */
  gas: Measurement;
  oneNote?: Measurement;
  relay?: RelayPath;
  /** Who pays when nobody relays it. */
  payer: "you" | "solver";
}
type RowSpec = Omit<GasRow, "gas" | "oneNote" | "relay"> & {
  gas: string;
  oneNote?: string;
  relay?: { operation: string; gas: string; claim: boolean };
};
const ROWS: RowSpec[] = [
  {
    id: "approval",
    label: en("Approve a token"),
    detail: en("Once per token, before a first deposit from your wallet"),
    gas: "approval",
    payer: "you",
  },
  {
    id: "deposit-idle",
    label: en("Deposit · idle"),
    detail: en("Relayed: signed with a permit, no approval"),
    gas: "deposit-idle",
    relay: {
      operation: "deposit",
      gas: "deposit-sponsored-idle",
      claim: false,
    },
    payer: "you",
  },
  {
    id: "deposit-aave",
    label: en("Deposit · Aave"),
    detail: en("Relayed: signed with a permit, no approval"),
    gas: "deposit-aave",
    relay: {
      operation: "deposit",
      gas: "deposit-sponsored-aave",
      claim: false,
    },
    payer: "you",
  },
  {
    id: "send",
    label: en("Send (reclaimable)"),
    gas: "transfer-2",
    oneNote: "transfer-1",
    relay: { operation: "transfer", gas: "transfer-2-relayed", claim: true },
    payer: "you",
  },
  {
    id: "claim",
    label: en("Claim a payment"),
    gas: "claim-2",
    oneNote: "claim-1",
    relay: { operation: "transfer", gas: "transfer-2-relayed", claim: true },
    payer: "you",
  },
  {
    id: "direct",
    label: en("Direct send"),
    gas: "direct-2",
    oneNote: "direct-1",
    relay: { operation: "direct", gas: "direct-2-relayed", claim: true },
    payer: "you",
  },
  {
    id: "split",
    label: en("Split a note"),
    gas: "split-2",
    oneNote: "split-1",
    relay: { operation: "settle", gas: "split-2-relayed", claim: true },
    payer: "you",
  },
  {
    id: "withdraw",
    label: "Withdraw",
    gas: "withdraw-2",
    oneNote: "withdraw-1",
    relay: { operation: "withdraw", gas: "withdraw-2-relayed", claim: false },
    payer: "you",
  },
  {
    id: "convert",
    label: en("Switch idle ↔ Aave"),
    gas: "convert-idle-aave-2",
    relay: {
      operation: "convert",
      gas: "convert-idle-aave-2-relayed",
      claim: false,
    },
    payer: "you",
  },
  {
    id: "swap",
    label: en("Swap (intent fill)"),
    detail: en(
      "The solver that fills it pays the gas; it is priced into your fill",
    ),
    gas: "intent-fill-2",
    oneNote: "intent-fill-1",
    payer: "solver",
  },
  {
    id: "cancel",
    label: en("Cancel an order"),
    gas: "cancel",
    payer: "you",
  },
  {
    id: "rfq",
    label: en("RFQ trade (both legs)"),
    gas: "rfq-2",
    oneNote: "rfq-1",
    relay: { operation: "rfq", gas: "rfq-2-relayed", claim: true },
    payer: "you",
  },
  {
    id: "combine",
    label: en("Combine eight notes"),
    detail: en("How a relayer claims the fee notes it is paid with"),
    gas: "consolidate-8",
    payer: "you",
  },
];
export function gasRows(data: MeasuredGas = MEASURED): GasRow[] {
  // The relayer quotes the more expensive switch direction for the requested note count.
  function estimate(id: string) {
    const forward = measurement(id, data);
    if (forward.action !== "convert") return forward;
    const reverse = data.measurements.find(
      (m) => m.id === id.replace("convert-idle-aave-", "convert-aave-idle-"),
    );
    return reverse && reverse.gas > forward.gas ? reverse : forward;
  }
  const has = (id: string) => data.measurements.some((m) => m.id === id);
  // A row whose action has no measurement in `data` is left out, and so is a missing variant.
  return ROWS.filter((row) => has(row.gas)).map((row) => ({
    ...row,
    // A permit is only an option when we can actually quote the relayed deposit.
    detail:
      row.relay?.operation === "deposit" && !has(row.relay.gas)
        ? undefined
        : row.detail,
    gas: estimate(row.gas),
    oneNote:
      row.oneNote && has(row.oneNote) ? estimate(row.oneNote) : undefined,
    relay:
      row.relay && has(row.relay.gas)
        ? { ...row.relay, gas: estimate(row.relay.gas) }
        : undefined,
  }));
}
/** The transaction a relayer pays for when it claims its fee notes, `claimBatch` at a time. */
export const claimMeasurement = (data: MeasuredGas = MEASURED) =>
  measurement("consolidate-8", data);

// ---------------------------------------------------------------------------------------------
// Cost maths. All amounts are wei (bigint) until display.

export const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** Ethereum fork measurements are averaged over tree positions. Match the relayer's allowance
 * for differences in custody, tree depth, and the state when the transaction is signed. */
export const MEASURED_GAS_ALLOWANCE_BPS = 11_500;
/** Measured gas as a relayer charges it, rounded up. */
export const relayedGas = (gas: number) =>
  Number(ceilDiv(BigInt(gas) * BigInt(MEASURED_GAS_ALLOWANCE_BPS), 10_000n));
/** A measurement with the gas a relayer charges for it. */
const asRelayed = (m: Measurement): Measurement => ({
  ...m,
  gas: relayedGas(m.gas),
});

export interface EthereumFees {
  /** The latest block; the fees are for the block after it. */
  block: number;
  /** Next block's base fee. */
  baseFee: bigint;
  priorityFee: bigint;
  /** baseFee + priorityFee: what a transaction pays per gas now. */
  price: bigint;
}
export interface BaseFees {
  block: number;
  /** The L2 execution price per gas (base fee plus tip). */
  gasPrice: bigint;
  /** The oracle's L1 data fee per representative calldata, keyed by `calldataKey`. */
  l1Fees: Record<string, bigint>;
  /** Operator fee: a constant plus a linear part, read at 0 and at 1,000,000 gas. */
  operator: { constant: bigint; perMillion: bigint };
}

export const ethereumCost = (gas: number, fees: EthereumFees) =>
  BigInt(gas) * fees.price;

export const operatorFee = (gas: number, fees: BaseFees) =>
  fees.operator.constant +
  (fees.operator.perMillion * BigInt(gas)) / 1_000_000n;

export const calldataKey = (calldata: Measurement["calldata"]) =>
  `${calldata.bytes}:${calldata.zero}`;

/** L2 execution plus the L1 data fee and any operator fee. Undefined without the L1 fee read. */
export function baseCost(m: Measurement, fees: BaseFees) {
  const l1 = fees.l1Fees[calldataKey(m.calldata)];
  if (l1 === undefined) return undefined;
  return BigInt(m.gas) * fees.gasPrice + l1 + operatorFee(m.gas, fees);
}

/** One fee note's share of the consolidation that claims `batch` of them. */
export const claimShare = (consolidationWei: bigint, batch: number) =>
  ceilDiv(consolidationWei, BigInt(batch));

export interface RelayerFee {
  /** The relayed transaction's own cost. */
  executionWei: bigint;
  /** Its share of claiming the fee note later; zero for an action paid in tokens. */
  claimWei: bigint;
  markupBps: number;
  markupWei: bigint;
  /** The relayer's advertised minimum profit per action, added after the markup. */
  floorWei: bigint;
  totalWei: bigint;
}
/**
 * feeETH = (gas × price + claim share) × (1 + markup) + minimum profit, the markup rounded up to
 * the wei: the relayer's own formula. `gas` and the claim's gas are `relayedGas`.
 */
export function relayerFee(
  executionWei: bigint,
  claimWei: bigint,
  markupBps: number,
  floorWei = 0n,
): RelayerFee {
  const subtotal = executionWei + claimWei;
  const marked = ceilDiv(subtotal * BigInt(10_000 + markupBps), 10_000n);
  return {
    executionWei,
    claimWei,
    markupBps,
    markupWei: marked - subtotal,
    floorWei,
    totalWei: marked + floorWei,
  };
}

/** USD price as an integer with eight decimals, the precision Chainlink and Binance report. */
const usdE8 = (usd: number) => {
  if (!Number.isFinite(usd) || usd <= 0) throw new RangeError("Invalid price");
  return BigInt(Math.round(usd * 1e8));
};
/** `wei` of ETH in a token's smallest units at the given USD prices, rounded up. */
export function weiToTokenUnits(
  wei: bigint,
  ethUsd: number,
  tokenUsd: number,
  decimals: number,
) {
  return ceilDiv(
    wei * usdE8(ethUsd) * 10n ** BigInt(decimals),
    usdE8(tokenUsd) * 10n ** 18n,
  );
}

// ---------------------------------------------------------------------------------------------
// The table the page renders: pure, from fee reads, prices and the relayer's markup.

export interface FeeToken {
  symbol: string;
  decimals: number;
  usd?: number;
}
export interface PricedFee extends RelayerFee {
  units?: bigint;
}
export interface PricedRow {
  row: GasRow;
  ethereum?: { wei: bigint; usd?: number };
  base?: { wei: bigint; usd?: number };
  relay?: {
    operation: string;
    markupBps: number;
    ethereum?: PricedFee;
    base?: PricedFee;
  };
}
export function priceRows(input: {
  rows?: GasRow[];
  claim?: Measurement;
  claimBatch?: number;
  ethereum?: EthereumFees;
  base?: BaseFees;
  ethUsd?: number;
  token: FeeToken;
  markup: (operation: string) => number;
  /** The relayer's advertised `minimumProfitWei`; zero when it advertises none. */
  minimumProfitWei?: bigint;
}): PricedRow[] {
  const rows = input.rows ?? gasRows();
  const claim = input.claim ?? claimMeasurement();
  const batch = input.claimBatch ?? MEASURED.claimBatch;
  const usd = (wei: bigint) =>
    input.ethUsd === undefined
      ? undefined
      : (Number(wei) / 1e18) * input.ethUsd;
  const units = (wei: bigint) =>
    input.ethUsd === undefined || input.token.usd === undefined
      ? undefined
      : weiToTokenUnits(
          wei,
          input.ethUsd,
          input.token.usd,
          input.token.decimals,
        );
  // A relayer charges its claim and the action it relays at `relayedGas`.
  const ethereumClaim = input.ethereum
    ? claimShare(ethereumCost(relayedGas(claim.gas), input.ethereum), batch)
    : undefined;
  const baseClaimCost = input.base
    ? baseCost(asRelayed(claim), input.base)
    : undefined;
  const baseClaim =
    baseClaimCost === undefined ? undefined : claimShare(baseClaimCost, batch);
  return rows.map((row) => {
    const ethereumWei =
      input.ethereum && ethereumCost(row.gas.gas, input.ethereum);
    const baseWei = input.base && baseCost(row.gas, input.base);
    let relay: PricedRow["relay"];
    if (row.relay) {
      const markupBps = input.markup(row.relay.operation);
      const priced = (execution?: bigint, claimWei?: bigint) => {
        if (
          execution === undefined ||
          (row.relay!.claim && claimWei === undefined)
        )
          return undefined;
        const fee = relayerFee(
          execution,
          row.relay!.claim ? claimWei! : 0n,
          markupBps,
          input.minimumProfitWei ?? 0n,
        );
        return { ...fee, units: units(fee.totalWei) };
      };
      relay = {
        operation: row.relay.operation,
        markupBps,
        ethereum: priced(
          input.ethereum &&
            ethereumCost(relayedGas(row.relay.gas.gas), input.ethereum),
          ethereumClaim,
        ),
        base: priced(
          input.base && baseCost(asRelayed(row.relay.gas), input.base),
          baseClaim,
        ),
      };
    }
    return {
      row,
      ethereum:
        ethereumWei === undefined
          ? undefined
          : { wei: ethereumWei, usd: usd(ethereumWei) },
      base:
        baseWei === undefined ? undefined : { wei: baseWei, usd: usd(baseWei) },
      relay,
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Live reads: JSON-RPC over fetch, batched, with every failure reported as "unavailable".

type Fetch = typeof fetch;
export interface RpcCall {
  method: string;
  params: unknown[];
}
export type RpcResult = { result?: unknown; error?: unknown };

async function post(url: string, body: unknown, fetcher: Fetch) {
  const response = await fetcher(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`RPC answered ${response.status}`);
  return response.json();
}
/** Batched calls, twenty per request; one at a time when the endpoint refuses batches. */
export async function rpcCalls(
  url: string,
  calls: RpcCall[],
  fetcher: Fetch = fetch,
): Promise<RpcResult[]> {
  const results: RpcResult[] = [];
  for (let start = 0; start < calls.length; start += 20) {
    const chunk = calls.slice(start, start + 20);
    const body = chunk.map((call, index) => ({
      jsonrpc: "2.0",
      id: start + index + 1,
      ...call,
    }));
    const answer = await post(url, body, fetcher);
    if (Array.isArray(answer)) {
      for (const [index] of chunk.entries()) {
        const item = answer.find((entry) => entry?.id === start + index + 1);
        results.push(
          item
            ? { result: item.result, error: item.error }
            : { error: "missing" },
        );
      }
    } else {
      for (const item of body) {
        const single = await post(url, item, fetcher);
        results.push({ result: single?.result, error: single?.error });
      }
    }
  }
  return results;
}
const quantity = (value: unknown, name: string) => {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value))
    throw new Error(`Invalid ${name}`);
  return BigInt(value);
};
function header(block: unknown, now: number) {
  const b = block as { number?: unknown; timestamp?: unknown } | null;
  if (!b) throw new Error("No latest block");
  const number = Number(quantity(b.number, "block number"));
  const age = now / 1000 - Number(quantity(b.timestamp, "block time"));
  if (age > MAX_BLOCK_AGE_SECONDS)
    throw new Error("The RPC is behind the chain");
  return number;
}
function expectChain(result: RpcResult, chain: Chain) {
  if (
    result.error !== undefined ||
    quantity(result.result, "chain id") !== BigInt(CHAIN_IDS[chain])
  )
    throw new Error(
      chain === "ethereum"
        ? en("This RPC is not Ethereum mainnet")
        : en("This RPC is not Base"),
    );
}

const FEED = new Interface([
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
]);
/** Chainlink USD feeds on Ethereum for on-chain price mode: ETH and each fee token. */
export function ethereumUsdFeeds(symbols: string[]) {
  const feeds: (Feed & { symbol: string })[] = [
    { symbol: "ETH", ...ethereumOracles.nativeUsd },
  ];
  for (const asset of Object.values(ethereumOracles.assets)) {
    if (!("usd" in asset) || !symbols.includes(asset.symbol)) continue;
    for (const leg of [asset.usd].flat())
      feeds.push({ symbol: asset.symbol, ...leg });
  }
  return feeds;
}

/** Next block's base fee and the priority fee, from one batched read of an Ethereum RPC. */
export async function readEthereumFees(
  url: string,
  options: {
    feeds?: ReturnType<typeof ethereumUsdFeeds>;
    fetcher?: Fetch;
    now?: number;
  } = {},
): Promise<{ fees: EthereumFees; usd: Record<string, number> }> {
  const now = options.now ?? Date.now();
  const feeds = options.feeds ?? [];
  const addresses = [
    ...new Set(feeds.map((feed) => feed.address.toLowerCase())),
  ];
  const [chain, block, history, tip, ...answers] = await rpcCalls(
    url,
    [
      { method: "eth_chainId", params: [] },
      { method: "eth_getBlockByNumber", params: ["latest", false] },
      // Ten recent blocks' median tips: what transactions actually pay to be included.
      { method: "eth_feeHistory", params: ["0xa", "latest", [50]] },
      { method: "eth_maxPriorityFeePerGas", params: [] },
      ...addresses.map((address) => ({
        method: "eth_call",
        params: [
          {
            to: address,
            data: FEED.encodeFunctionData("latestRoundData"),
          },
          "latest",
        ],
      })),
    ],
    options.fetcher,
  );
  expectChain(chain, "ethereum");
  if (block.error !== undefined) throw new Error("No latest block");
  const number = header(block.result, now);
  const fees = history.result as {
    baseFeePerGas?: unknown[];
    reward?: unknown[][];
  } | null;
  if (history.error !== undefined || !fees?.baseFeePerGas?.length)
    throw new Error("No fee history");
  // The last entry is the base fee of the block after the newest one.
  const baseFee = quantity(fees.baseFeePerGas.at(-1), "base fee");
  // The median tip actually paid in recent blocks. A node's suggested tip
  // (eth_maxPriorityFeePerGas) can be far below it and would understate costs,
  // so it is only a fallback when the history has no rewards. The relayer
  // quotes with the same rule.
  const rewards = (fees.reward ?? [])
    .map((row) => row?.[0])
    .filter((value) => value !== undefined)
    .map((value) => quantity(value, "fee history reward"))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const priorityFee = rewards.length
    ? rewards[Math.floor(rewards.length / 2)]
    : quantity(tip.result, "priority fee");
  const usd: Record<string, number> = {};
  const unavailable = new Set<string>();
  for (const feed of feeds) {
    const answer = answers[addresses.indexOf(feed.address.toLowerCase())];
    try {
      if (answer.error !== undefined || typeof answer.result !== "string")
        throw new Error("Missing feed answer");
      const [, price, , updatedAt] = FEED.decodeFunctionResult(
        "latestRoundData",
        answer.result,
      );
      const age = now / 1000 - Number(updatedAt);
      if (BigInt(price) <= 0n || age > feed.maxAgeSeconds || age <= -300)
        throw new Error("Invalid or stale price");
      usd[feed.symbol] =
        (usd[feed.symbol] ?? 1) * (Number(price) / 10 ** feed.decimals);
    } catch {
      unavailable.add(feed.symbol);
    }
  }
  for (const symbol of unavailable) delete usd[symbol];
  return {
    fees: { block: number, baseFee, priorityFee, price: baseFee + priorityFee },
    usd,
  };
}

const ORACLE = new Interface([
  "function getL1Fee(bytes) view returns (uint256)",
  "function getOperatorFee(uint256) view returns (uint256)",
]);
/**
 * Calldata that compresses like a measured transaction's: ABI words whose leading bytes are the
 * measured zero bytes, spread evenly, and whose other bytes are fixed pseudo-random non-zero bytes
 * (proof data does not compress). Base's oracle prices it as it prices the real bytes.
 */
export function representativeCalldata(calldata: Measurement["calldata"]) {
  const bytes = new Uint8Array(calldata.bytes);
  let state = 0x9e3779b9;
  const zerosBefore = (position: number) =>
    Math.floor((position * calldata.zero) / Math.max(1, calldata.bytes));
  for (let start = 0; start < bytes.length; start += 32) {
    const end = Math.min(bytes.length, start + 32);
    const zeros = zerosBefore(end) - zerosBefore(start);
    for (let at = start + zeros; at < end; at++) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      bytes[at] = state & 0xff || 1;
    }
  }
  return (
    "0x" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
  );
}

/** Base's L2 price, the oracle's L1 data fee for each calldata shape, and its operator fee. */
export async function readBaseFees(
  url: string,
  shapes: Measurement["calldata"][],
  options: { fetcher?: Fetch; now?: number } = {},
): Promise<BaseFees> {
  const now = options.now ?? Date.now();
  const unique = [
    ...new Map(shapes.map((shape) => [calldataKey(shape), shape])).values(),
  ];
  const call = (data: string) => ({
    method: "eth_call",
    params: [{ to: BASE_GAS_PRICE_ORACLE, data }, "latest"],
  });
  const [chain, block, price, operatorZero, operatorMillion, ...l1] =
    await rpcCalls(
      url,
      [
        { method: "eth_chainId", params: [] },
        { method: "eth_getBlockByNumber", params: ["latest", false] },
        { method: "eth_gasPrice", params: [] },
        call(ORACLE.encodeFunctionData("getOperatorFee", [0])),
        call(ORACLE.encodeFunctionData("getOperatorFee", [1_000_000])),
        ...unique.map((shape) =>
          call(
            ORACLE.encodeFunctionData("getL1Fee", [
              representativeCalldata(shape),
            ]),
          ),
        ),
      ],
      options.fetcher,
    );
  expectChain(chain, "base");
  if (block.error !== undefined) throw new Error("No latest block");
  const number = header(block.result, now);
  if (price.error !== undefined) throw new Error("No gas price");
  const uint = (answer: RpcResult, name: string) => {
    if (answer.error !== undefined || typeof answer.result !== "string")
      throw new Error(`No ${name}`);
    return BigInt(ORACLE.decodeFunctionResult("getL1Fee", answer.result)[0]);
  };
  const constant = uint(operatorZero, "operator fee");
  const l1Fees: Record<string, bigint> = {};
  for (const [index, shape] of unique.entries())
    l1Fees[calldataKey(shape)] = uint(l1[index], "L1 data fee");
  return {
    block: number,
    gasPrice: quantity(price.result, "gas price"),
    l1Fees,
    operator: {
      constant,
      perMillion: uint(operatorMillion, "operator fee") - constant,
    },
  };
}
/** Every calldata shape the table prices on Base. */
export function baseShapes(
  rows: GasRow[] = gasRows(),
  claim = claimMeasurement(),
) {
  return [
    claim.calldata,
    ...rows.flatMap((row) => [
      row.gas.calldata,
      ...(row.relay ? [row.relay.gas.calldata] : []),
    ]),
  ];
}

// ---------------------------------------------------------------------------------------------
// The relayer's advertised markup, per operation, from `/relay/info` `pricing`.

export interface RelayerMarkup {
  /** Basis points over gas cost for an operation. */
  markup: (operation: string) => number;
  /** The minimum profit the relayer adds to every fee (`pricing.minimumProfitWei`). */
  minimumProfitWei: bigint;
  /** False when the relayer was unreachable or does not advertise a markup. */
  advertised: boolean;
}
const bps = (value: unknown) => {
  const raw =
    value && typeof value === "object"
      ? ((value as Record<string, unknown>).serviceMarkupBps ??
        (value as Record<string, unknown>).markupBps)
      : value;
  const number =
    typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw;
  return typeof number === "number" &&
    Number.isInteger(number) &&
    number >= 0 &&
    number <= 10_000
    ? number
    : undefined;
};
/**
 * Reads `pricing` from a relayer's `/relay/info`: a global `serviceMarkupBps`, per-operation
 * overrides under `operations` (each an object carrying `serviceMarkupBps`, or a number of basis
 * points), and `minimumProfitWei`.
 */
export function parseRelayerMarkup(info: unknown): RelayerMarkup {
  const pricing = (info as { pricing?: unknown } | null)?.pricing;
  if (!pricing || typeof pricing !== "object")
    return {
      markup: () => DEFAULT_RELAYER_MARKUP_BPS,
      minimumProfitWei: 0n,
      advertised: false,
    };
  const record = pricing as Record<string, unknown>;
  const floor = record.minimumProfitWei;
  const minimumProfitWei =
    typeof floor === "string" && /^\d{1,30}$/.test(floor) ? BigInt(floor) : 0n;
  const global = bps(record.serviceMarkupBps ?? record.markupBps);
  const nested = (record.operations ?? record.overrides) as
    | Record<string, unknown>
    | undefined;
  const forOperation = (operation: string) =>
    bps(nested && typeof nested === "object" ? nested[operation] : undefined) ??
    bps(record[operation]);
  const known = [
    "deposit",
    "transfer",
    "direct",
    "settle",
    "withdraw",
    "convert",
    "rfq",
  ];
  if (
    global === undefined &&
    !known.some((operation) => forOperation(operation) !== undefined)
  )
    return {
      markup: () => DEFAULT_RELAYER_MARKUP_BPS,
      minimumProfitWei: 0n,
      advertised: false,
    };
  return {
    markup: (operation) =>
      forOperation(operation) ?? global ?? DEFAULT_RELAYER_MARKUP_BPS,
    minimumProfitWei,
    advertised: true,
  };
}
export async function readRelayerMarkup(
  relayerUrl: string | undefined,
  fetcher: Fetch = fetch,
) {
  if (!relayerUrl) return parseRelayerMarkup(undefined);
  try {
    const response = await fetcher(`${relayerUrl}/relay/info`, {
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return parseRelayerMarkup(undefined);
    return parseRelayerMarkup(await response.json());
  } catch {
    return parseRelayerMarkup(undefined);
  }
}

// ---------------------------------------------------------------------------------------------
// Which RPCs the page reads. On Ethereum mainnet it is the app's own RPC (a custom one when set);
// otherwise, and always for Base, a saved gas-station RPC or a public default.

export const GAS_STATION_RPC_KEYS = {
  ethereum: "seal:gas-station:rpc:v1:ethereum",
  base: "seal:gas-station:rpc:v1:base",
} as const;
export function normalizeGasStationRpc(value: string) {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Enter a complete HTTPS RPC URL.");
  }
  const loopback = ["localhost", "127.0.0.1"].includes(url.hostname);
  if (
    value.length > 2048 ||
    url.username ||
    url.password ||
    url.hash ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
  )
    throw new Error(
      "Use HTTPS, or HTTP on localhost / 127.0.0.1. URL passwords and fragments are not supported.",
    );
  return url.href;
}
export function savedGasStationRpc(chain: Chain): string | undefined {
  try {
    const saved = localStorage.getItem(GAS_STATION_RPC_KEYS[chain]);
    return saved ? normalizeGasStationRpc(saved) : undefined;
  } catch {
    return undefined;
  }
}
export function saveGasStationRpc(chain: Chain, url?: string) {
  try {
    if (url)
      localStorage.setItem(
        GAS_STATION_RPC_KEYS[chain],
        normalizeGasStationRpc(url),
      );
    else localStorage.removeItem(GAS_STATION_RPC_KEYS[chain]);
  } catch (error) {
    if (url && error instanceof Error && /RPC|HTTP/.test(error.message))
      throw error;
    throw new Error(
      "Could not save this setting. Allow browser storage and try again.",
    );
  }
}
/** The app reads Ethereum mainnet itself only when it is deployed there. */
export const appReadsMainnet = (config: Pick<Config, "chainId" | "local">) =>
  config.chainId === 1 && !config.local;
export function gasStationRpcs(
  config: Pick<Config, "chainId" | "local" | "rpcUrl">,
) {
  const ethereum = appReadsMainnet(config)
    ? { url: config.rpcUrl, source: "app" as const }
    : savedGasStationRpc("ethereum")
      ? { url: savedGasStationRpc("ethereum")!, source: "custom" as const }
      : { url: PUBLIC_RPC.ethereum, source: "public" as const };
  const savedBase = savedGasStationRpc("base");
  const base = savedBase
    ? { url: savedBase, source: "custom" as const }
    : { url: PUBLIC_RPC.base, source: "public" as const };
  return { ethereum, base };
}
/** One `eth_chainId` read, so a saved RPC is for the chain it is saved for. */
export async function checkGasStationRpc(
  chain: Chain,
  url: string,
  fetcher: Fetch = fetch,
) {
  const [answer] = await rpcCalls(
    url,
    [{ method: "eth_chainId", params: [] }],
    fetcher,
  );
  expectChain(answer, chain);
}

// ---------------------------------------------------------------------------------------------
// Display.

const decimal = (value: number, digits: number) =>
  new Intl.NumberFormat("en-US", {
    maximumSignificantDigits: digits,
    // Fees are never shown lower than they are.
    roundingMode: "ceil",
  } as Intl.NumberFormatOptions).format(value);
export const formatGwei = (wei: bigint) =>
  `${decimal(Number(wei) / 1e9, 4)} gwei`;
export const formatEth = (wei: bigint) =>
  `${decimal(Number(wei) / 1e18, 3)} ETH`;
export const formatGas = (gas: number) => gas.toLocaleString("en-US");
/** Keep estimates conservative, but don't round a price of $1.0001 up to $1.01. */
export function formatUsd(usd?: number, kind: "cost" | "price" = "cost") {
  if (usd === undefined) return undefined;
  if (usd > 0 && usd < 0.01) return "< $0.01";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: kind === "price" && usd < 10 ? 4 : 2,
    roundingMode: kind === "price" ? "halfExpand" : "ceil",
  } as Intl.NumberFormatOptions).format(usd);
}
export function formatToken(units: bigint, decimals: number, symbol: string) {
  const value = Number(units) / 10 ** decimals;
  const text =
    value >= 1
      ? new Intl.NumberFormat("en-US", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
          roundingMode: "ceil",
        } as Intl.NumberFormatOptions).format(value)
      : decimal(value, 3);
  return `${text} ${symbol}`;
}
export const formatMarkup = (markupBps: number) =>
  `${new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(markupBps / 100)}%`;
