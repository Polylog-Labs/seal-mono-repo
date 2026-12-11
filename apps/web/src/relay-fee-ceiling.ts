import { Contract, ZeroAddress } from "ethers";
import { isBatchTier, type BatchTier } from "@seal-pool/sdk/stark";
import { nativeUsd } from "../../../config/relay-oracles.ethereum.json";
import budgets from "../../../config/gas-estimates.json";
import measured from "../../../config/measured-gas.json";
import paper from "../../../config/whitepaper-gas.json";
import { ethereumFeeds, type Feed } from "./onchain-prices";
import { accountRpc, latestBlock } from "./rpc";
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

/** The four settlement receipts for this tier measure idle ETH withdrawals. The common
 * route and one root commit are shared, while each withdrawal pays its own payout allowance. */
function batchGas(operation: Operation, slot: Slot, newRoot: boolean) {
  const route = paper.measurements.find(
    (row) => row.id === `batch-${slot.tier}`,
  );
  if (!route || (operation !== "withdraw" && operation !== "transfer"))
    throw new Error("Unsupported batch fee tier or operation.");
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

/** Maximum wallet-authorized service markup. The standard relayer's fixed profit floor is zero. */
export function feeCeilingWei(
  operation: Operation,
  gasPrice: bigint,
  newRoot = false,
  slot?: Slot,
) {
  if (slot)
    return roundUp(batchGas(operation, slot, newRoot) * gasPrice * 130n, 100n);
  const gas =
    operation === "rfq"
      ? 2n * BigInt(budgets.gas.transfer)
      : operation === "convert"
        ? 6_000_000n
        : BigInt(budgets.gas[operation]);
  const notes =
    operation === "transfer" || operation === "consolidate" ? claimShare : 0n;
  return (
    ((gas + notes + (newRoot ? commit : 0n)) * gasPrice * 130n + 99n) / 100n
  );
}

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

/** Check direct charges and each batch tier against the wallet's prices at the same block.
 * Withdrawals, conversions and deposits pay in underlying units. Private fee notes and RFQs pay in shares. */
export async function checkMainnetFee(
  config: Config,
  operation: Operation,
  id: string,
  fee: bigint | readonly { tier?: BatchTier; fee: string }[],
  newRoot = false,
) {
  if ((config.fork?.chainId ?? config.chainId) !== 1) return;
  const charges = new Map<BatchTier | undefined, bigint>();
  if (typeof fee === "bigint") {
    if (fee < 0n) throw new Error("Invalid fee amount.");
    if (fee > 0n) charges.set(undefined, fee);
  } else {
    for (const quote of fee) {
      if (!isBatchTier(quote.tier))
        throw new Error("Unsupported batch fee tier.");
      const amount = BigInt(quote.fee);
      if (amount < 0n) throw new Error("Invalid fee amount.");
      if (amount > (charges.get(quote.tier) ?? 0n))
        charges.set(quote.tier, amount);
    }
  }
  if (!charges.size) return;
  const pool = config.sealPool;
  const position = pool?.positions.find((p) => BigInt(p.id) === BigInt(id));
  if (!pool || !position) throw new Error("Invalid fee position.");
  const rpc = accountRpc(config);
  const [block, fees] = await Promise.all([latestBlock(rpc), rpc.getFeeData()]);
  if (block.baseFeePerGas == null || fees.maxPriorityFeePerGas == null)
    throw new Error("The wallet could not verify the Ethereum gas price.");
  const nextBase = roundUp(block.baseFeePerGas * 9n, 8n);
  // A batch prices its start another eighth above the next base fee.
  const gasPrice =
    (typeof fee === "bigint" ? nextBase : roundUp(nextBase * 9n, 8n)) +
    fees.maxPriorityFeePerGas;
  const at = { blockTag: block.number };
  let prices: { native: bigint; token: bigint } | undefined;
  if (
    position.token.toLowerCase() !== ZeroAddress &&
    position.token.toLowerCase() !== pool.weth?.toLowerCase()
  ) {
    const feeds = ethereumFeeds()[position.token.toLowerCase()];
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
      [nativeUsd, ...feeds].map(read),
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
  await Promise.all(
    Array.from(charges, async ([tier, amount]) => {
      const wei = feeCeilingWei(
        operation,
        gasPrice,
        newRoot,
        tier === undefined
          ? undefined
          : { tier, token: position.token, mode: position.mode },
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
  if ((config.fork?.chainId ?? config.chainId) !== 1) return;
  if (!networkShares || !/^\d{1,39}$/.test(networkShares))
    throw new Error("The maker did not disclose a valid network fee.");
  await checkMainnetFee(config, "rfq", position, BigInt(networkShares));
}
