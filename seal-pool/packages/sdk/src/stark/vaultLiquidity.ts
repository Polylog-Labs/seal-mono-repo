/**
 * How much of a position can leave the pool now, keyed by `positionId` (there are no vault
 * contracts on the hash-based pool: `SealPool` holds every position itself, docs/hash-based/SPEC.md
 * §1.3, §4.2).
 *
 * - An idle position pays out of the pool's own token balance (ETH: its ether balance). Idle
 *   positions of one token share that balance with nothing else: the Aave position of the same
 *   token holds aTokens instead.
 * - An Aave position redeems from Aave: the reserve's active (56) and paused (60) bits gate it,
 *   frozen (57) leaves exits open, and on Aave >= 3.1 the reserve's virtual balance bounds it.
 *   `previewRedeem(id, totalShares(id))` is what all of the position's notes are worth.
 */
import { Interface, ZeroAddress } from "ethers";
import { SEAL_POOL } from "./abi.js";
import { positionOf } from "./position.js";

const AAVE_POOL = new Interface([
  "function getConfiguration(address) view returns ((uint256 data))",
  "function getVirtualUnderlyingBalance(address) view returns (uint128)",
]);
const TOKEN = new Interface([
  "function balanceOf(address) view returns (uint256)",
]);
const VIRTUAL_ACCOUNTING_BIT = 252n;
const ACTIVE_BIT = 56n;
const FROZEN_BIT = 57n;
const PAUSED_BIT = 60n;
const bit = (word: bigint, index: bigint) => ((word >> index) & 1n) === 1n;

export const AAVE_PAUSED_TEXT = "Aave has paused withdrawals for this asset.";
export const AAVE_INACTIVE_TEXT =
  "Aave has deactivated this asset's reserve, so withdrawals are closed.";

/** One view call: `eth_call` of `data` to `to`, every read of a lookup at the same block. */
export type PositionRead = (call: {
  to: string;
  data: string;
}) => Promise<string>;
/** The ether balance of an address, at the same block. */
export type BalanceRead = (address: string) => Promise<bigint>;

export interface PositionExitState {
  /** Assets that can leave the position now; zero while Aave blocks withdrawals. */
  withdrawable: bigint;
  /** Available reserve cash, when Aave uses virtual accounting. */
  available?: bigint;
  /** What all the position's notes are worth (`previewRedeem(id, totalShares(id))`). */
  owed: bigint;
  blocked?: "paused" | "inactive";
  frozen: boolean;
}

async function call(
  read: PositionRead,
  to: string,
  abi: Interface,
  method: string,
  args: unknown[] = [],
) {
  return abi.decodeFunctionResult(
    method,
    await read({ to, data: abi.encodeFunctionData(method, args) }),
  );
}

/** Whether and how much of `position` can leave `pool` now. */
export async function positionExitState(options: {
  read: PositionRead;
  balance: BalanceRead;
  pool: string;
  position: string;
  /** WETH: ETH's Aave position supplies it. */
  weth?: string;
}): Promise<PositionExitState> {
  const { read, pool, position } = options;
  const { token, mode } = positionOf(position);
  const id = BigInt(position);
  const [shares] = await call(read, pool, SEAL_POOL, "totalShares", [id]);
  const owed =
    shares === 0n
      ? 0n
      : ((
          await call(read, pool, SEAL_POOL, "previewRedeem", [id, shares])
        )[0] as bigint);
  if (mode === "idle") {
    const held =
      token === ZeroAddress
        ? await options.balance(pool)
        : ((await call(read, token, TOKEN, "balanceOf", [pool]))[0] as bigint);
    return { withdrawable: held < owed ? held : owed, owed, frozen: false };
  }
  const [aave] = await call(read, pool, SEAL_POOL, "aavePool");
  const asset = token === ZeroAddress ? options.weth : token;
  if (!asset || aave === ZeroAddress)
    return { withdrawable: 0n, owed, blocked: "inactive", frozen: false };
  const configuration = BigInt(
    (await call(read, aave, AAVE_POOL, "getConfiguration", [asset]))[0][0],
  );
  const frozen = bit(configuration, FROZEN_BIT);
  const blocked = !bit(configuration, ACTIVE_BIT)
    ? ("inactive" as const)
    : bit(configuration, PAUSED_BIT)
      ? ("paused" as const)
      : undefined;
  if (blocked) return { withdrawable: 0n, owed, blocked, frozen };
  if (!bit(configuration, VIRTUAL_ACCOUNTING_BIT))
    return { withdrawable: owed, owed, frozen };
  const virtual = BigInt(
    (
      await call(read, aave, AAVE_POOL, "getVirtualUnderlyingBalance", [asset])
    )[0],
  );
  return { withdrawable: virtual < owed ? virtual : owed, available: virtual, owed, frozen };
}
