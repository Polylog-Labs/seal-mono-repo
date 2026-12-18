// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice Verify the 16-slot aggregate proof against its 16 digest limbs (SPEC §A.5).
/// @dev The generated verifier returns true on success and reverts with VerifyFailed on failure.
interface IRootVerifier {
    function verify(bytes calldata proof, uint256[16] calldata statement)
        external
        view
        returns (bool);
}
