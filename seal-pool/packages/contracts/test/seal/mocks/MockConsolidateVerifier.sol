// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { IConsolidateVerifier } from "../../../src/contracts/seal/verifiers/IConsolidateVerifier.sol";

/// @dev Accept proofs by default or simulate the verifier's VerifyFailed revert.
contract MockConsolidateVerifier is IConsolidateVerifier {
    bool public accept = true;

    error VerifyFailed(uint256 code);

    function setAccept(bool a) external {
        accept = a;
    }

    function verify(bytes calldata, uint256[93] calldata) external view returns (bool) {
        if (!accept) revert VerifyFailed(0);
        return true;
    }
}

/// @dev The pool must also reject a verifier that returns false.
contract FalseConsolidateVerifier is IConsolidateVerifier {
    function verify(bytes calldata, uint256[93] calldata) external pure returns (bool) {
        return false;
    }
}
