import { Contract, ZeroAddress } from "ethers";
import { nativeUsd } from "../../../config/relay-oracles.ethereum.json";
import budgets from "../../../config/gas-estimates.json";
import measured from "../../../config/measured-gas.json";
import { ethereumFeeds, type Feed } from "./onchain-prices";
import { accountRpc, latestBlock } from "./rpc";
import type { Config } from "./types";

type Operation =
  | "deposit"
  | "transfer"
  | "withdraw"
  | "convert"
  | "consolidate"
  | "batch"
  | "rfq";
const gasOf = (id: string) =>
  BigInt(measured.measurements.find((row) => row.id === id)!.gas);
const commit = gasOf("commit-root");
const batch = gasOf("batch-3");
const claimShare =
  (gasOf("consolidate-8") + BigInt(measured.claimBatch) - 1n) /
  BigInt(measured.claimBatch);

/** Maximum wallet-authorized service markup. The standard relayer's fixed profit floor is zero. */
export function feeCeilingWei(
  operation: Operation,
  gasPrice: bigint,
  newRoot = false,
) {
  const gas =
    operation === "batch"
      ? batch
      : operation === "rfq"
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

/** The wallet reads prices and the position's exchange rate at one block. The relayer supplies
 * only the amount being checked. The result is in underlying units for deposits and shares otherwise. */
export async function checkMainnetFee(
  config: Config,
  operation: Operation,
  id: string,
  fee: bigint,
  newRoot = false,
) {
  if ((config.fork?.chainId ?? config.chainId) !== 1 || fee === 0n) return;
  const pool = config.sealPool;
  const position = pool?.positions.find((p) => BigInt(p.id) === BigInt(id));
  if (!pool || !position || fee < 0n) throw new Error("Invalid fee position.");
  const rpc = accountRpc(config);
  const [block, fees] = await Promise.all([latestBlock(rpc), rpc.getFeeData()]);
  if (block.baseFeePerGas == null || fees.maxPriorityFeePerGas == null)
    throw new Error("The wallet could not verify the Ethereum gas price.");
  const gasPrice =
    (block.baseFeePerGas * 9n + 7n) / 8n + fees.maxPriorityFeePerGas;
  const wei = feeCeilingWei(operation, gasPrice, newRoot);
  let limit = wei;
  const at = { blockTag: block.number };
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
    const [native, ...prices] = await Promise.all(
      [nativeUsd, ...feeds].map(read),
    );
    const token = prices.reduce((a, b) => (a * b) / 10n ** 18n, 10n ** 18n);
    limit = feeTokenCeiling(wei, position.decimals, native, token);
  }
  if (operation !== "deposit" && position.mode === "aave")
    limit = BigInt(
      await new Contract(
        pool.pool,
        [
          "function previewDeposit(address,uint256,uint256) view returns(uint256)",
        ],
        rpc,
      ).previewDeposit(position.token, 1n, limit, at),
    );
  if (fee > limit)
    throw new Error(
      "This relayer fee exceeds the wallet’s independently calculated limit.",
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
