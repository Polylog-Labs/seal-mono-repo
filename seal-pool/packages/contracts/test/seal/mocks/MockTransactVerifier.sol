// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { ITransactVerifier } from "../../../src/contracts/seal/verifiers/ITransactVerifier.sol";

/// Accepts every proof, or rejects every proof as the real verifier does (`VerifyFailed`).
contract MockTransactVerifier is ITransactVerifier {
    bool public accept = true;

    error VerifyFailed(uint256 code);

    function setAccept(bool a) external {
        accept = a;
    }

    function verify(bytes calldata, uint256[124] calldata) external view returns (bool) {
        if (!accept) revert VerifyFailed(0);
        return true;
    }
}

/// Returns false instead of reverting: the pool must not take that as a pass.
contract FalseTransactVerifier is ITransactVerifier {
    function verify(bytes calldata, uint256[124] calldata) external pure returns (bool) {
        return false;
    }
}
