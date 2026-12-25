import { Contract, ZeroAddress, toQuantity } from "ethers";
import { isBatchTier, type BatchTier } from "@seal-pool/sdk/stark";
import { nativeUsd } from "../../../config/relay-oracles.ethereum.json";
import baseOracles from "../../../config/relay-oracles.base.json";
import budgets from "../../../config/gas-estimates.json";
import measured from "../../../config/measured-gas.json";
import paper from "../../../config/whitepaper-gas.json";
import { baseFeeds, ethereumFeeds, type Feed } from "./onchain-prices";
import { accountRpc, latestBlock, type MinedBlock } from "./rpc";
import type { Config } from "./types";

type Operation =
  | "deposit"
  | "transfer"
  | "withdraw"
  | "convert"
  | "consolidate"
  | "rfq";
const gasOf = (id: string) =>
  BigInt(measured.measurements.find((row) => row.id === id)!.gas);
const commit = gasOf("commit-root");
// The permit, two adapter transfers and the pool deposit share this budget
// (domain/deposit.rs DEPOSIT_GAS). A wallet-paid deposit skips the adapter.
const sponsoredDepositGas = 800_000n;
const maxMarkupBps = 3_000n;
const claimShare =
  (gasOf("consolidate-8") + BigInt(measured.claimBatch) - 1n) /
  BigInt(measured.claimBatch);

interface Slot {
  tier: BatchTier;
  token: string;
  mode: string;
}
const roundUp = (value: bigint, by: bigint) => (value + by - 1n) / by;
const budget = (gas: bigint) =>
  roundUp(gas * BigInt(budgets.headroomBps), 10_000n);

/** The measured settlement of a batch of this tier, for a slot of `operation`. */
function batchRoute(operation: Operation, slot: Slot) {
  const route = paper.measurements.find(
    (row) => row.id === `batch-${slot.tier}`,
  );
  if (!route || (operation !== "withdraw" && operation !== "transfer"))
    throw new Error("Unsupported batch fee tier or operation.");
  return route;
}

/** The four settlement receipts for this tier measure idle ETH withdrawals. The common
 * route and one root commit are shared, while each withdrawal pays its own payout allowance. */
function batchGas(operation: Operation, slot: Slot, newRoot: boolean) {
  const route = batchRoute(operation, slot);
  let gas = roundUp(budget(BigInt(route.gas) + commit), BigInt(slot.tier));
  if (operation === "transfer") gas += budget(claimShare);
  else {
    // SealPool caps each of the two token transfers at 100,000 gas.
    if (slot.token.toLowerCase() !== ZeroAddress) gas += 200_000n;
    // Allow for the reserve withdrawal as in the released relayer's batch pricing.
    if (slot.mode === "aave") gas += 300_000n;
  }
  return gas + (newRoot ? budget(commit) : 0n);
}

/** The gas budget of one charge of `operation` on the direct route. */
const directGas = (operation: Operation) =>
  operation === "rfq"
    ? 2n * BigInt(budgets.gas.transfer)
    : operation === "deposit"
      ? sponsoredDepositGas
      : BigInt(budgets.gas[operation]);

/** Maximum wallet-authorized service markup. The standard relayer's fixed profit floor is zero.
 * `dataWei` is what the charge pays beyond gas on Base: its L1 data and operator fees
 * (`dataTransactions`), under the same markup. */
export function feeCeilingWei(
  operation: Operation,
  gasPrice: bigint,
  newRoot = false,
  slot?: Slot,
  dataWei = 0n,
) {
  const withMarkup = (gas: bigint) =>
    roundUp((gas * gasPrice + dataWei) * (10_000n + maxMarkupBps), 10_000n);
  if (slot) return withMarkup(batchGas(operation, slot, newRoot));
  const notes =
    operation === "transfer" || operation === "consolidate" ? claimShare : 0n;
  return withMarkup(directGas(operation) + notes + (newRoot ? commit : 0n));
}

/**
 * The most bytes the wallet lets a relayer price one relayed transaction at on Base: 128 KiB, the
 * most Geth and Reth accept into their mempools. The relayer charges Base's L1 data fee for its
 * `unsignedBytes` per action, sponsored deposits included (intent-service-rs `Rpc::costs_at`):
 * 98,304 by default, and it accepts up to 294,912 (docs/operations/SIMPLE_RELAYER.md).
 */
const RELAY_BYTES = 131_072n;
/** The bytes the relayer prices an inline root commit at (domain/quote.rs `ROOT_COMMIT_BYTES`). */
const commitBytes = 200n;

/**
 * The transactions a charge of `operation` pays for on Base, as the relayer prices them: each
 * with the gas its operator fee is read for, the bytes its L1 data fee is read for, and the
 * number of charges that share it (`per`). A consolidation is two transactions and an RFQ
 * settlement carries two proofs, so each allows twice the bytes. A batch's settlement is
 * allowed at least its measured calldata with the planning headroom.
 */
function dataTransactions(
  operation: Operation,
  newRoot = false,
  slot?: Slot,
): { gas: bigint; bytes: bigint; per: bigint }[] {
  const claim = {
    gas: gasOf("consolidate-8"),
    bytes: RELAY_BYTES,
    per: BigInt(measured.claimBatch),
  };
  const commitment = { gas: commit, bytes: commitBytes, per: 1n };
  const own = slot
    ? (() => {
        const route = batchRoute(operation, slot);
        const bytes = budget(BigInt(route.calldataBytes));
        return {
          gas: budget(BigInt(route.gas) + commit),
          bytes: bytes > RELAY_BYTES ? bytes : RELAY_BYTES,
          per: BigInt(slot.tier),
        };
      })()
    : {
        gas: directGas(operation),
        bytes:
          operation === "rfq" || operation === "consolidate"
            ? 2n * RELAY_BYTES
            : RELAY_BYTES,
        per: 1n,
      };
  return [
    own,
    ...(operation === "transfer" || (!slot && operation === "consolidate")
      ? [claim]
      : []),
    ...(newRoot ? [commitment] : []),
  ];
}

const GAS_PRICE_ORACLE = [
  "function getL1FeeUpperBound(uint256) view returns (uint256)",
  "function getOperatorFee(uint256) view returns (uint256)",
];

/**
 * The tip a relayer charges, as intent-service-rs reads it (domain/quote.rs `median_tip`): the
 * median of the ten blocks' median rewards up to `block`, the upper one of an even count, empty
 * blocks left out; the node's suggestion when none paid one. On Base the node suggests a floor
 * that paid tips sit above. Undefined when the history doesn't hold together.
 */
async function paidTip(rpc: ReturnType<typeof accountRpc>, block: number) {
  const history = (await rpc.send("eth_feeHistory", [
    toQuantity(10),
    toQuantity(block),
    [50],
  ])) as { reward?: unknown; gasUsedRatio?: unknown } | null;
  const rewards = Array.isArray(history?.reward) ? history.reward : [];
  const tips: bigint[] = [];
  if (rewards.length) {
    const used = history?.gasUsedRatio;
    if (!Array.isArray(used) || used.length !== rewards.length)
      return undefined;
    for (const [index, reward] of rewards.entries()) {
      const ratio = used[index];
      if (
        !Array.isArray(reward) ||
        reward.length !== 1 ||
        typeof reward[0] !== "string" ||
        typeof ratio !== "number" ||
        !(ratio >= 0 && ratio <= 1)
      )
        return undefined;
      if (ratio > 0) tips.push(BigInt(reward[0]));
    }
  }
  tips.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (tips.length) return tips[tips.length >> 1];
  const suggested = await rpc.send("eth_maxPriorityFeePerGas", []);
  return typeof suggested === "string" ? BigInt(suggested) : undefined;
}

/**
 * The chains whose relayer fees the wallet bounds on its own, with the relayer's own price feeds
 * for each. Base adds each transaction's L1 data and operator fees, read from its gas price
 * oracle at the same block.
 */
const feeChains: Record<
  number,
  { nativeUsd: Feed; feeds: () => Record<string, Feed[]>; oracle?: string }
> = {
  1: { nativeUsd, feeds: ethereumFeeds },
  8453: {
    nativeUsd: baseOracles.nativeUsd,
    feeds: baseFeeds,
    oracle: baseOracles.networkFees.gasPriceOracle,
  },
};

/** Convert a bounded execution cost into the fee token's smallest units. All oracle arithmetic
 * stays integral, including products such as WBTC/BTC times BTC/USD. */
export function feeTokenCeiling(
  wei: bigint,
  decimals: number,
  native: bigint,
  token: bigint,
) {
  if (native <= 0n || token <= 0n) throw new Error("Invalid fee conversion.");
  const divisor = 10n ** 18n * token;
  return (wei * native * 10n ** BigInt(decimals) + divisor - 1n) / divisor;
}

type Fees =
  | bigint
  | { expected: bigint; maximum: bigint }
  | readonly { tier?: BatchTier; fee: string }[];
type Charge = { amount: bigint; tier?: BatchTier; signing?: boolean };

function chargesFor(operation: Operation, fee: Fees): Charge[] {
  if (
    operation === "deposit" &&
    (typeof fee === "bigint" || !("expected" in fee))
  )
    throw new Error("Missing deposit fee amounts.");
  if (typeof fee === "bigint") {
    if (fee < 0n) throw new Error("Invalid fee amount.");
    return fee > 0n ? [{ amount: fee }] : [];
  }
  if ("expected" in fee) {
    if (
      operation !== "deposit" ||
      fee.expected <= 0n ||
      fee.maximum < fee.expected
    )
      throw new Error("Invalid deposit fee amounts.");
    return [{ amount: fee.expected }, { amount: fee.maximum, signing: true }];
  }
  const highest = new Map<BatchTier, bigint>();
  for (const quote of fee) {
    if (!isBatchTier(quote.tier))
      throw new Error("Unsupported batch fee tier.");
    const amount = BigInt(quote.fee);
    if (amount < 0n) throw new Error("Invalid fee amount.");
    if (amount > (highest.get(quote.tier) ?? 0n))
      highest.set(quote.tier, amount);
  }
  return Array.from(highest, ([tier, amount]) => ({ tier, amount }));
}

/** Check direct charges and each batch tier against the wallet's prices at the same block, on
 * Ethereum and on Base. Withdrawals, conversions and deposits pay in underlying units. Private fee
 * notes and RFQs pay in shares. */
export async function checkMainnetFee(
  config: Config,
  operation: Operation,
  id: string,
  fee: Fees,
  newRoot = false,
  // Reuse the block just read to validate a replacement quote's deadline.
  atBlock?: MinedBlock,
) {
  const chain = feeChains[config.fork?.chainId ?? config.chainId];
  if (!chain) return;
  const charges = chargesFor(operation, fee);
  if (!charges.length) return;
  const pool = config.sealPool;
  const position = pool?.positions.find((p) => BigInt(p.id) === BigInt(id));
  if (!pool || !position) throw new Error("Invalid fee position.");
  const rpc = accountRpc(config);
  const [block, fees] = await Promise.all([
    atBlock ?? latestBlock(rpc),
    // Base's suggested tip is a floor: the relayer charges the tip recent blocks paid.
    chain.oracle ? undefined : rpc.getFeeData(),
  ]);
  const tip =
    block.baseFeePerGas == null
      ? undefined
      : chain.oracle
        ? await paidTip(rpc, block.number)
        : fees?.maxPriorityFeePerGas;
  if (block.baseFeePerGas == null || tip == null) {
    if (chain.oracle)
      throw new Error("The wallet could not verify the Base gas price.");
    throw new Error("The wallet could not verify the Ethereum gas price.");
  }
  const nextBase = roundUp(block.baseFeePerGas * 9n, 8n);
  const at = { blockTag: block.number };
  let prices: { native: bigint; token: bigint } | undefined;
  if (
    position.token.toLowerCase() !== ZeroAddress &&
    position.token.toLowerCase() !== pool.weth?.toLowerCase()
  ) {
    const feeds = chain.feeds()[position.token.toLowerCase()];
    if (!feeds?.length)
      throw new Error("The wallet has no fee price feed for this token.");
    const read = async (feed: Feed) => {
      const [round, answer, , updated, answered] = await new Contract(
        feed.address,
        [
          "function latestRoundData() view returns(uint80,int256,uint256,uint256,uint80)",
        ],
        rpc,
      ).latestRoundData(at);
      if (
        answer <= 0n ||
        updated <= 0n ||
        updated > BigInt(block.timestamp) ||
        BigInt(block.timestamp) - updated > BigInt(feed.maxAgeSeconds) ||
        answered < round
      )
        throw new Error("The wallet could not verify a fresh fee token price.");
      return (BigInt(answer) * 10n ** 18n) / 10n ** BigInt(feed.decimals);
    };
    const [native, ...legs] = await Promise.all(
      [chain.nativeUsd, ...feeds].map(read),
    );
    prices = {
      native,
      token: legs.reduce((a, b) => (a * b) / 10n ** 18n, 10n ** 18n),
    };
  }
  const shares =
    operation === "transfer" ||
    operation === "consolidate" ||
    operation === "rfq";
  const converter =
    shares && position.mode === "aave"
      ? new Contract(
          pool.pool,
          [
            "function previewDeposit(address,uint256,uint256) view returns(uint256)",
          ],
          rpc,
        )
      : undefined;
  // Base's L1 data and operator fees for each transaction a charge pays for, read once per size.
  const oracle = chain.oracle
    ? new Contract(chain.oracle, GAS_PRICE_ORACLE, rpc)
    : undefined;
  const reads = new Map<string, Promise<bigint>>();
  const oracleRead = (
    method: "getL1FeeUpperBound" | "getOperatorFee",
    value: bigint,
  ): Promise<bigint> => {
    const key = `${method}:${value}`;
    const known = reads.get(key);
    if (known) return known;
    const read = oracle!
      .getFunction(method)(value, at)
      .then((fee: bigint) => BigInt(fee));
    reads.set(key, read);
    return read;
  };
  const dataWei = async (slot?: Slot) => {
    if (!oracle) return 0n;
    const fees = await Promise.all(
      dataTransactions(operation, newRoot, slot).map(
        async ({ gas, bytes, per }) =>
          roundUp(
            (await oracleRead("getL1FeeUpperBound", bytes)) +
              (await oracleRead("getOperatorFee", gas)),
            per,
          ),
      ),
    );
    return fees.reduce((sum, fee) => sum + fee, 0n);
  };
  await Promise.all(
    charges.map(async ({ tier, amount, signing }) => {
      // A deposit's signed maximum allows twice the next base fee. Its expected
      // charge uses the ordinary price. Neither doubles the tip, nor Base's data fees.
      const base = signing
        ? 2n * nextBase
        : tier
          ? roundUp(nextBase * 9n, 8n)
          : nextBase;
      const slot =
        tier === undefined
          ? undefined
          : { tier, token: position.token, mode: position.mode };
      const wei = feeCeilingWei(
        operation,
        base + tip,
        newRoot,
        slot,
        await dataWei(slot),
      );
      let limit = prices
        ? feeTokenCeiling(wei, position.decimals, prices.native, prices.token)
        : wei;
      if (converter)
        limit = BigInt(
          await converter.previewDeposit(position.token, 1n, limit, at),
        );
      // The relayer adds one smallest share after rounding a private fee note.
      if (operation === "transfer" || operation === "consolidate") limit += 1n;
      if (amount > limit)
        throw new Error(
          "This relayer fee exceeds the wallet’s independently calculated limit.",
        );
    }),
  );
}

/** A mainnet maker must disclose the network charge before the wallet can compare it. */
export async function checkMainnetRfqFee(
  config: Config,
  position: string,
  networkShares?: string,
) {
  if (!feeChains[config.fork?.chainId ?? config.chainId]) return;
  if (!networkShares || !/^\d{1,39}$/.test(networkShares))
    throw new Error("The maker did not disclose a valid network fee.");
  await checkMainnetFee(config, "rfq", position, BigInt(networkShares));
}
