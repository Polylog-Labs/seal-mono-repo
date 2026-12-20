// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TransactPV} from "./TransactPV.sol";

/// @title Consolidation public values
/// @notice Decode eight inputs and one output (SPEC §6.2). The transaction context fixes
/// the recipient, fee and action hash to zero.
///
/// | Offset | Values     |                                     |
/// |--------|------------|-------------------------------------|
/// | 0      | root[8]    | one root for all inputs             |
/// | 8      | nf[8][8]   |                                     |
/// | 72     | cmOut[8]   |                                     |
/// | 80     | ctx[8]     | 30-bit limbs of the context hash    |
/// | 88     | scope[5]   | the pool's scope (SPEC §1.6, §6.2)  |
library ConsolidatePV {
    uint256 internal constant P = 2_130_706_433;
    uint256 internal constant N = 93;
    uint256 internal constant N_IN = 8;
    uint256 internal constant DIGEST = 8;

    uint256 internal constant ROOT = 0;
    uint256 internal constant NF = 8;
    uint256 internal constant CM_OUT = 72;
    uint256 internal constant CTX = 80;
    uint256 internal constant SCOPE = 88;

    error NonCanonicalValue(uint256 index);

    /// Reverts unless every value is < P.
    function checkCanonical(uint256[N] calldata pv) internal pure {
        for (uint256 i = 0; i < N; ++i) {
            // forge-lint: disable-next-line
            if (pv[i] >= P) revert NonCanonicalValue(i);
        }
    }

    function root(uint256[N] calldata pv) internal pure returns (bytes32) {
        return _digest(pv, ROOT);
    }

    function nullifier(uint256[N] calldata pv, uint256 i) internal pure returns (bytes32) {
        return _digest(pv, NF + DIGEST * i);
    }

    function commitment(uint256[N] calldata pv) internal pure returns (bytes32) {
        return _digest(pv, CM_OUT);
    }

    /// Consolidation uses the transaction context with zero recipient, fee and action hash (SPEC §6.2).
    function ctx(
        address pool,
        address relayer,
        bytes32 memoHash,
        bytes32 hint,
        uint256 expiry
    ) internal view returns (uint256[8] memory) {
        return TransactPV.ctx(pool, TransactPV.Ctx(address(0), relayer, 0, bytes32(0), memoHash, hint, expiry));
    }

    /// Match the consolidation context against the proof.
    function ctxMatches(
        uint256[N] calldata pv,
        address pool,
        address relayer,
        bytes32 memoHash,
        bytes32 hint,
        uint256 expiry
    ) internal view returns (bool) {
        uint256[8] memory expected = ctx(pool, relayer, memoHash, hint, expiry);
        for (uint256 i = 0; i < 8; ++i) {
            if (pv[CTX + i] != expected[i]) return false;
        }
        return true;
    }

    /// Match the pool and chain scope used by individual spends (SPEC §1.6).
    function scopeMatches(uint256[N] calldata pv, address pool) internal view returns (bool) {
        uint256[5] memory expected = TransactPV.scope(pool);
        for (uint256 i = 0; i < TransactPV.SCOPE_LIMBS; ++i) {
            if (pv[SCOPE + i] != expected[i]) return false;
        }
        return true;
    }

    function _digest(uint256[N] calldata pv, uint256 offset) private pure returns (bytes32 digest) {
        uint256 word = 0;
        for (uint256 i = 0; i < DIGEST; ++i) {
            word = (word << 32) | pv[offset + i];
        }
        digest = bytes32(word);
    }
}
