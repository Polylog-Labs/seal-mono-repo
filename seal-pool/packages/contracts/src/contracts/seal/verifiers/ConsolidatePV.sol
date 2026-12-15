// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TransactPV} from "./TransactPV.sol";

/// @title The public values of a ConsolidateAir<8, 1> proof (docs/SPEC.md §6.2)
/// @notice The one place that knows the consolidation layout; the ctx encoding is TransactPV's
/// (the same ten words, with recipient = fee = actionHash = 0).
///
/// | Offset | Values     |                                     |
/// |--------|------------|-------------------------------------|
/// | 0      | root[16]   | one root for all inputs             |
/// | 16     | nf[8][16]  |                                     |
/// | 144    | cmOut[16]  |                                     |
/// | 160    | ctx[8]     | 30-bit limbs of the context hash    |
/// | 168    | scope[5]   | the pool's scope (SPEC §1.6, §6.2)  |
library ConsolidatePV {
    uint256 internal constant P = 2_130_706_433;
    uint256 internal constant N = 173;
    uint256 internal constant N_IN = 8;
    uint256 internal constant DIGEST = 16;

    uint256 internal constant ROOT = 0;
    uint256 internal constant NF = 16;
    uint256 internal constant CM_OUT = 144;
    uint256 internal constant CTX = 160;
    uint256 internal constant SCOPE = 168;

    error NonCanonicalValue(uint256 index);

    /// Check both the 16-bit digest limbs and the remaining field elements.
    function checkCanonical(uint256[N] calldata pv) internal pure {
        for (uint256 i = 0; i < N; ++i) {
            if (pv[i] >= (i < CTX ? 0x10000 : P)) revert NonCanonicalValue(i);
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

    /// The ctx limbs of a consolidation submitted to `pool` on this chain: TransactPV's
    /// encoding with recipient = 0, fee = 0 and actionHash = 0 (SPEC §6.2).
    function ctx(
        address pool,
        address relayer,
        bytes32 memoHash,
        bytes32 hint,
        uint256 expiry
    ) internal view returns (uint256[8] memory) {
        return TransactPV.ctx(pool, TransactPV.Ctx(address(0), relayer, 0, bytes32(0), memoHash, hint, expiry));
    }

    /// True iff `pv`'s ctx limbs are those of `ctx(pool, relayer, memoHash, hint, expiry)`.
    function ctxMatches(
        uint256[N] calldata pv,
        address pool,
        address relayer,
        bytes32 memoHash,
        bytes32 hint,
        uint256 expiry
    ) internal view returns (bool) {
        uint256[8] memory want = ctx(pool, relayer, memoHash, hint, expiry);
        for (uint256 i = 0; i < 8; ++i) {
            if (pv[CTX + i] != want[i]) return false;
        }
        return true;
    }

    /// True iff `pv`'s scope limbs are this chain's and `pool`'s (SPEC §1.6).
    function scopeMatches(uint256[N] calldata pv, address pool) internal view returns (bool) {
        uint256[5] memory want = TransactPV.scope(pool);
        for (uint256 i = 0; i < TransactPV.SCOPE_LIMBS; ++i) {
            if (pv[SCOPE + i] != want[i]) return false;
        }
        return true;
    }

    function _digest(uint256[N] calldata pv, uint256 at) private pure returns (bytes32 d) {
        uint256 x;
        for (uint256 i = 0; i < DIGEST; ++i) {
            uint256 limb = pv[at + i];
            x = (x << 16) | ((limb & 0xff) << 8) | (limb >> 8);
        }
        d = bytes32(x);
    }
}
