// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// The direct TransactAir<2, 3> verifier (TransactVerifierP100T) over the 124 public values
/// of docs/SPEC.md §2.2 (layout: TransactPV). Returns true, or reverts with
/// `VerifyFailed(uint256 code)` on a bad proof.
interface ITransactVerifier {
    function verify(bytes calldata proof, uint256[124] calldata pv) external view returns (bool);
}
