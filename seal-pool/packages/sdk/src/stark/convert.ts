/**
 * Private idle ↔ Aave conversion (`ConvertAdapter`, docs/hash-based/SPEC.md §4.11): the owner's
 * proof withdraws `shares` of one position to the adapter, which deposits what it received into
 * the same token's other position for `ownerPrecommitment`. The proof binds
 * `convertHash = keccak256(abi.encode(CONVERT_DOMAIN, chainId, adapter, toPosition,
 * ownerPrecommitment))`, so neither can change. The wallet derives `ownerPrecommitment` from the
 * proof's first nullifier (`credit.rho`), so the words rebuild the converted note.
 */
import { AbiCoder, getAddress, id, keccak256 } from "ethers";

/** `keccak256("pq3.convert")`. */
export const CONVERT_DOMAIN = id("pq3.convert");

export function convertHash(
  chainId: bigint,
  adapter: string,
  toPosition: string,
  ownerPrecommitment: string,
) {
  return keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ["bytes32", "uint256", "address", "uint256", "bytes32"],
      [
        CONVERT_DOMAIN,
        chainId,
        getAddress(adapter),
        BigInt(toPosition),
        ownerPrecommitment,
      ],
    ),
  );
}
