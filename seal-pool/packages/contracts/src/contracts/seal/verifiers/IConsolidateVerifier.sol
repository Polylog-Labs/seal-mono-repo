// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice Verify an eight-input, one-output consolidation against its 93 public values (SPEC §6.2).
/// @dev The generated verifier returns true on success and reverts with VerifyFailed on failure.
interface IConsolidateVerifier {
    function verify(bytes calldata proof, uint256[93] calldata pv) external view returns (bool);
}
