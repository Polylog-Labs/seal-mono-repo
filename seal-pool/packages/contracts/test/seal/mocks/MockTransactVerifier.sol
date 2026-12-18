// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { ITransactVerifier } from "../../../src/contracts/seal/verifiers/ITransactVerifier.sol";

/// @dev Accept proofs by default or simulate the verifier's VerifyFailed revert.
contract MockTransactVerifier is ITransactVerifier {
    bool public accept = true;

    error VerifyFailed(uint256 code);

    function setAccept(bool a) external {
        accept = a;
    }

    function verify(bytes calldata, uint256[76] calldata) external view returns (bool) {
        if (!accept) revert VerifyFailed(0);
        return true;
    }
}

/// @dev The pool must also reject a verifier that returns false.
contract FalseTransactVerifier is ITransactVerifier {
    function verify(bytes calldata, uint256[76] calldata) external pure returns (bool) {
        return false;
    }
}
