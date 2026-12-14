import assert from "node:assert/strict";
import {
  Contract,
  getAddress,
  ZeroAddress,
  type JsonRpcProvider,
} from "ethers";

export const RAY = 10n ** 27n;
const virtualShares = 1_000_000n;

/** The Ethereum Aave deployment floors both the scaled mint and the displayed
 * aToken balance. Carry any prior balance forward at the supply block's index. */
export function checkSupply(
  amount: bigint,
  before: bigint,
  after: bigint,
  index: bigint,
  balance: bigint,
) {
  assert.ok(
    index >= RAY && before >= 0n && amount > 0n,
    "Invalid Aave supply inputs",
  );
  const minted = (amount * RAY) / index;
  assert.ok(minted > 0n, "Supply minted no scaled balance");
  assert.equal(after, before + minted, "Scaled aToken mint differs");
  assert.equal(balance, (after * index) / RAY, "aToken balance differs");
}

/** _depositAave prices the old scaled units at the deposit block's index,
 * before the new supply. The parent block's balance can already be stale. */
export function checkPosition(
  amount: bigint,
  index: bigint,
  scaledBefore: bigint,
  supplyBefore: bigint,
  issued: bigint,
  supplyAfter: bigint,
  balanceAfter: bigint,
  preview: bigint,
) {
  const assets = (scaledBefore * index) / RAY;
  const shares = (amount * (supplyBefore + virtualShares)) / (assets + 1n);
  assert.ok(shares > 0n, "Deposit would issue no shares");
  assert.equal(issued, shares, "Deposit share issuance differs");
  assert.equal(
    supplyAfter,
    supplyBefore + shares,
    "Total share supply differs",
  );
  assert.equal(
    preview,
    (shares * (balanceAfter + 1n)) / (supplyAfter + virtualShares),
    "Redeem preview differs",
  );
  return assets;
}

/** One deposit in its own block on the isolated fork. Earlier holders,
 * donations and interest are reflected in the existing scaled balance. */
export async function checkAaveDeposit(
  rpc: JsonRpcProvider,
  pool: string,
  position: string,
  reserve: string,
  aave: string,
  block: number,
  amount: bigint,
  shares: bigint,
) {
  assert.ok(Number.isSafeInteger(block) && block > 0);
  const before = { blockTag: block - 1 };
  const at = { blockTag: block };
  const vault = new Contract(
    pool,
    [
      "function aTokenOf(address) view returns(address)",
      "function totalShares(uint256) view returns(uint256)",
      "function previewRedeem(uint256,uint256) view returns(uint256)",
    ],
    rpc,
  );
  const address = await vault.aTokenOf(reserve, at);
  assert.notEqual(address, ZeroAddress);
  const token = new Contract(
    address,
    [
      "function UNDERLYING_ASSET_ADDRESS() view returns(address)",
      "function POOL() view returns(address)",
      "function balanceOf(address) view returns(uint256)",
      "function scaledBalanceOf(address) view returns(uint256)",
    ],
    rpc,
  );
  assert.equal(await token.UNDERLYING_ASSET_ADDRESS(at), getAddress(reserve));
  assert.equal(await token.POOL(at), getAddress(aave));
  const market = new Contract(
    aave,
    ["function getReserveNormalizedIncome(address) view returns(uint256)"],
    rpc,
  );
  const index: bigint = await market.getReserveNormalizedIncome(reserve, at);
  const scaledBefore: bigint = await token.scaledBalanceOf(pool, before);
  const scaledAfter: bigint = await token.scaledBalanceOf(pool, at);
  const reserveBefore: bigint = await token.balanceOf(pool, before);
  const reserveAfter: bigint = await token.balanceOf(pool, at);
  checkSupply(amount, scaledBefore, scaledAfter, index, reserveAfter);
  const supplyBefore: bigint = await vault.totalShares(position, before);
  const supplyAfter: bigint = await vault.totalShares(position, at);
  const preview: bigint = await vault.previewRedeem(position, shares, at);
  const repricedBalance = checkPosition(
    amount,
    index,
    scaledBefore,
    supplyBefore,
    shares,
    supplyAfter,
    reserveAfter,
    preview,
  );
  return {
    supplyBefore,
    supplyAfter,
    scaledBefore,
    repricedBalance,
    aToken: address,
    reserveBalanceBefore: reserveBefore,
    reserveBalanceAfter: reserveAfter,
    scaledAfter,
    index,
    preview,
  };
}
