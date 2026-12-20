/**
 * Quote a public withdrawal from public balances at one block. The RPC learns
 * the position, never the shares, beneficiary, executor or fee.
 */
import {
  Contract,
  ZeroAddress,
  getAddress,
  type BlockTag,
  type Provider,
} from "ethers";
import { SEAL_POOL_ABI } from "./abi.js";
import { positionOf } from "./position.js";

const RAY = 10n ** 27n;
export const AAVE_VIRTUAL_SHARES = 1_000_000n;

/** An implausibly low balance would spend more shares than the typed amount implies. */
export class FalseRateError extends Error {
  constructor() {
    super("The reported Aave balance is below the launch rate.");
    this.name = "FalseRateError";
  }
}

/** Aave yield and pool rounding favour existing shares. Allow a thousandth of the
 * supply plus 1,000 asset units for rounding on nearly empty positions. */
export function checkAaveRate({
  totalAssets,
  totalSupply,
}: {
  totalAssets: bigint;
  totalSupply: bigint;
}) {
  if (
    (totalAssets + 1_000n) * AAVE_VIRTUAL_SHARES * 1000n <
    (totalSupply + AAVE_VIRTUAL_SHARES) * 999n
  )
    throw new FalseRateError();
}

/** The still-live Sepolia pool makes a single withdrawal to itself. */
const SEPOLIA_SINGLE_WITHDRAWAL = "0x0b81b27c1f6be9e38e3c26a1704733a8605525d3";

export interface PayoutQuote {
  /** Assets before fees and any rounding for two payees. */
  assets: bigint;
  /** Only ERC-20 reserves which pay the beneficiaries directly need this. */
  index?: bigint;
}

type PayoutRelay = { executor: string; publicFee?: bigint };
type PayoutSource = { rpc: Provider; pool: string; chainId: bigint };

const debit = (value: bigint, index: bigint) =>
  (value * RAY + index - 1n) / index;

/** SealPool.previewPayout, including the fee. Two beneficiaries must fit
 * the scaled units of a single burn. One beneficiary takes the full quote. */
export function payoutAssets(
  { assets, index }: PayoutQuote,
  recipient: string,
  relay?: PayoutRelay,
): bigint {
  const fee = relay?.publicFee ?? 0n;
  if (fee < 0n || fee > assets)
    throw new Error("The payout cannot cover the relay fee.");
  if (
    !relay ||
    index === undefined ||
    fee === 0n ||
    fee === assets ||
    getAddress(recipient) === getAddress(relay.executor)
  )
    return assets;
  if (index < RAY) throw new Error("Invalid Aave income index");
  const net = ((debit(assets, index) - debit(fee, index)) * index) / RAY;
  if (net === 0n)
    throw new Error("The payout is too small to split after rounding.");
  return net + fee < assets ? net + fee : assets;
}

/** The minimum gross at this index, or a budget for the split at settlement.
 * Aave rounds the recipient and fee debits up separately. */
export function grossForPayout(
  net: bigint,
  index: bigint | undefined,
  recipient: string,
  relay?: PayoutRelay,
  timing: "snapshot" | "settlement" = "snapshot",
): bigint {
  const fee = relay?.publicFee ?? 0n;
  if (net <= 0n || fee < 0n) throw new RangeError("Invalid payout amount");
  const gross = net + fee;
  if (
    !relay ||
    index === undefined ||
    fee === 0n ||
    getAddress(recipient) === getAddress(relay.executor)
  )
    return gross;
  if (index < RAY) throw new Error("Invalid Aave income index");
  const feeUnits = debit(fee, index);
  if (timing === "settlement") {
    // As income accrues the same gross can lose a scaled unit. Through
    // the next whole index the fixed fee burns at most feeUnits, each
    // worth at most unitBound in token base units. Rounding also costs
    // less than one scaled unit. Use the tighter bound for the debit.
    const unitBound = index / RAY + 1n;
    const cost = feeUnits * unitBound;
    return net + (cost < fee + unitBound ? cost : fee + unitBound);
  }
  const scaled = debit(net, index) + feeUnits;
  // Smallest x such that ceil(x * RAY / index) >= scaled.
  const required = ((scaled - 1n) * index) / RAY + 1n;
  return required > gross ? required : gross;
}

/** Public totals used by both account displays and transaction previews. */
export async function readPositionTotals(
  rpc: Provider,
  pool: string,
  position: string,
  blockTag?: BlockTag,
) {
  const { token, mode } = positionOf(position);
  const at = {
    blockTag:
      blockTag === undefined || blockTag === "latest"
        ? await rpc.getBlockNumber()
        : blockTag,
  };
  const contract = new Contract(pool, SEAL_POOL_ABI, rpc);
  const totalSupply: bigint = await contract.totalShares(position, at);
  if (mode === "idle")
    return {
      totalSupply,
      totalAssets: totalSupply,
      poolShares: totalSupply,
      virtualShares: 1n,
    };
  const asset = token === ZeroAddress ? await contract.weth(at) : token;
  const receipt = await contract.aTokenOf(asset, at);
  const totalAssets: bigint =
    receipt === ZeroAddress
      ? 0n
      : await new Contract(
          receipt,
          ["function balanceOf(address) view returns (uint256)"],
          rpc,
        ).balanceOf(pool, at);
  return {
    totalSupply,
    totalAssets,
    poolShares: totalSupply,
    virtualShares: AAVE_VIRTUAL_SHARES,
  };
}

/** A direct quote and every batch tier use the same block, even when their
 * fees require different numbers of shares. All amounts stay local. */
export async function readPayoutPreview(
  { rpc, pool, chainId }: PayoutSource,
  position: string,
) {
  const { token, mode } = positionOf(position);
  let index: bigint | undefined;
  let totals: Awaited<ReturnType<typeof readPositionTotals>> | undefined;
  let numerator = 1n;
  let denominator = 1n;
  if (mode === "aave") {
    const blockTag = await rpc.getBlockNumber();
    totals = await readPositionTotals(rpc, pool, position, blockTag);
    numerator = totals.totalAssets + 1n;
    denominator = totals.totalSupply + AAVE_VIRTUAL_SHARES;
    if (
      token !== ZeroAddress &&
      !(
        chainId === 11155111n &&
        pool.toLowerCase() === SEPOLIA_SINGLE_WITHDRAWAL
      )
    ) {
      const market = await new Contract(pool, SEAL_POOL_ABI, rpc).aavePool({
        blockTag,
      });
      index = await new Contract(
        market,
        ["function getReserveNormalizedIncome(address) view returns (uint256)"],
        rpc,
      ).getReserveNormalizedIncome(token, { blockTag });
    }
  }
  return {
    quote(shares: bigint): PayoutQuote {
      if (shares < 0n) throw new RangeError("Negative shares");
      if (totals && shares > totals.totalSupply)
        throw new RangeError(
          "This amount exceeds the shares the pool holds in this position.",
        );
      const assets = (shares * numerator) / denominator;
      return index === undefined ? { assets } : { assets, index };
    },
    sharesForNet(net: bigint, recipient: string, relay?: PayoutRelay) {
      // A typed target spends a variable number of shares. MAX uses quote() directly.
      if (totals) checkAaveRate(totals);
      const gross = grossForPayout(net, index, recipient, relay, "settlement");
      return (gross * denominator + numerator - 1n) / numerator;
    },
  };
}

export async function readPayoutQuote(
  source: PayoutSource,
  position: string,
  shares: bigint,
): Promise<PayoutQuote> {
  return (await readPayoutPreview(source, position)).quote(shares);
}
