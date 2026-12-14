// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { IConsolidateVerifier } from "../../../src/contracts/seal/verifiers/IConsolidateVerifier.sol";

/// Accepts every proof, or rejects every proof as the real verifier does (`VerifyFailed`).
contract MockConsolidateVerifier is IConsolidateVerifier {
    bool public accept = true;

    error VerifyFailed(uint256 code);

    function setAccept(bool a) external {
        accept = a;
    }

    function verify(bytes calldata, uint256[173] calldata) external view returns (bool) {
        if (!accept) revert VerifyFailed(0);
        return true;
    }
}

/// Returns false instead of reverting: the pool must not take that as a pass.
contract FalseConsolidateVerifier is IConsolidateVerifier {
    function verify(bytes calldata, uint256[173] calldata) external pure returns (bool) {
        return false;
    }
}
