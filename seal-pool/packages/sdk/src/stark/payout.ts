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

/** The still-live Sepolia pool makes a single withdrawal to itself. */
const SEPOLIA_SINGLE_WITHDRAWAL = "0x0b81b27c1f6be9e38e3c26a1704733a8605525d3";

export interface PayoutQuote {
  /** Assets before fees and any rounding for two payees. */
  assets: bigint;
  /** Only ERC-20 reserves which pay the beneficiaries directly need this. */
  index?: bigint;
}

/** SealPool.previewPayout, including the fee. Two beneficiaries must fit
 * the scaled units of a single burn. One beneficiary takes the full quote. */
export function payoutAssets(
  { assets, index }: PayoutQuote,
  recipient: string,
  relay?: { executor: string; publicFee?: bigint },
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
  const debit = (value: bigint) => (value * RAY + index - 1n) / index;
  const net = ((debit(assets) - debit(fee)) * index) / RAY;
  if (net === 0n)
    throw new Error("The payout is too small to split after rounding.");
  return net + fee < assets ? net + fee : assets;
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

/** Read a single snapshot for direct and batch fee offers. */
export async function readPayoutQuote(
  { rpc, pool, chainId }: { rpc: Provider; pool: string; chainId: bigint },
  position: string,
  shares: bigint,
): Promise<PayoutQuote> {
  const { token, mode } = positionOf(position);
  if (shares < 0n) throw new RangeError("Negative shares");
  if (mode === "idle") return { assets: shares };
  const blockTag = await rpc.getBlockNumber();
  const { totalSupply, totalAssets } = await readPositionTotals(
    rpc,
    pool,
    position,
    blockTag,
  );
  if (shares > totalSupply)
    throw new RangeError(
      "This amount exceeds the shares the pool holds in this position.",
    );
  const assets =
    (shares * (totalAssets + 1n)) / (totalSupply + AAVE_VIRTUAL_SHARES);
  if (
    token === ZeroAddress ||
    (chainId === 11155111n && pool.toLowerCase() === SEPOLIA_SINGLE_WITHDRAWAL)
  )
    return { assets };
  const market = await new Contract(pool, SEAL_POOL_ABI, rpc).aavePool({
    blockTag,
  });
  const index: bigint = await new Contract(
    market,
    ["function getReserveNormalizedIncome(address) view returns (uint256)"],
    rpc,
  ).getReserveNormalizedIncome(token, { blockTag });
  return { assets, index };
}
