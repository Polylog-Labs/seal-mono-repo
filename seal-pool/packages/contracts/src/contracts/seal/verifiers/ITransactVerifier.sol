// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice Verify a two-input, three-output transaction against its 76 public values (SPEC §2.2).
/// @dev The generated verifier returns true on success and reverts with VerifyFailed on failure.
interface ITransactVerifier {
    function verify(bytes calldata proof, uint256[76] calldata pv) external view returns (bool);
}
