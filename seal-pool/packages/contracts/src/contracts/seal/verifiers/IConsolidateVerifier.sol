// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// The direct ConsolidateAir<8, 1> verifier (ConsolidateVerifierP100T) over the 173 public
/// values of docs/SPEC.md §6.2 (layout: ConsolidatePV). Returns true, or reverts with
/// `VerifyFailed(uint256 code)` on a bad proof.
interface IConsolidateVerifier {
    function verify(bytes calldata proof, uint256[173] calldata pv) external view returns (bool);
}
