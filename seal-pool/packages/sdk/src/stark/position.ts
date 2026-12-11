/**
 * Pool positions (docs/hash-based/SPEC.md §1.3): `positionId = uint160(token) | mode << 160`, mode
 * 0 idle and 1 Aave; ETH is the zero address. A note's asset is its position, so conservation is
 * per position and one proof spends one position.
 */
import { ZeroAddress, getAddress, toBeHex } from "ethers";

export type PositionMode = "idle" | "aave";
export const MODE_IDLE = 0;
export const MODE_AAVE = 1;

/** A listed position as the deployment configuration names it. */
export interface PoolPosition {
  /** `token | mode << 160`, as 32 bytes of 0x hex. */
  id: string;
  /** The token, or the zero address for ETH. */
  token: string;
  mode: PositionMode;
  symbol: string;
  decimals: number;
}

const TOKEN_MASK = (1n << 160n) - 1n;

/** The id of `token` in `mode`, as 32 bytes of hex. */
export function positionId(token: string, mode: PositionMode): string {
  const word =
    BigInt(getAddress(token)) | (BigInt(mode === "aave" ? 1 : 0) << 160n);
  return toBeHex(word, 32);
}

/** The token and mode of a position id; anything above bit 160 other than the mode is refused. */
export function positionOf(id: string | bigint): {
  token: string;
  mode: PositionMode;
} {
  const word = BigInt(id);
  const mode = word >> 160n;
  if (word < 0n || mode > 1n) throw new Error("Invalid position id");
  return {
    token: getAddress(toBeHex(word & TOKEN_MASK, 20)),
    mode: mode === 1n ? "aave" : "idle",
  };
}

/** A position id in its canonical spelling: 32 bytes of lowercase hex. */
export function positionHex(id: string | bigint): string {
  positionOf(id);
  return toBeHex(BigInt(id), 32);
}

/** The same token's other position (idle ↔ Aave): a conversion's destination (§4.11). */
export function otherMode(id: string | bigint): string {
  return toBeHex(BigInt(positionHex(id)) ^ (1n << 160n), 32);
}

export const isEth = (id: string | bigint) =>
  positionOf(id).token === ZeroAddress;

export function samePosition(a: string | bigint, b: string | bigint) {
  return BigInt(a) === BigInt(b);
}
