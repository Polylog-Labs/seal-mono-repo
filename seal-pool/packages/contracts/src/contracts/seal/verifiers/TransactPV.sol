// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title Transaction public values
/// @notice Encode and decode the 76 values of a two-input, three-output proof (SPEC §2.2).
///
/// | Offset | Values         |                                              |
/// |--------|----------------|----------------------------------------------|
/// | 0      | root[8]        | one root for all inputs                      |
/// | 8      | nf[2][8]       |                                              |
/// | 24     | cmOut[3][8]    | payment, change, relayer fee note            |
/// | 48     | pubAsset[6]    | asset if publicOut != 0, else 0 (27-bit)     |
/// | 54     | publicOut[8]   | 16-bit limbs, shares leaving the pool        |
/// | 62     | ctx[8]         | 30-bit limbs of the context hash             |
/// | 70     | scope[5]       | 30-bit limbs of the pool's scope (§1.6)      |
/// | 75     | refund         | One for a pending-input refund (SPEC §1.7)  |
///
/// A digest packs eight 32-bit limbs into a bytes32, most significant limb first (SPEC §0.3).
/// Each public value is a canonical KoalaBear field element below P.
library TransactPV {
    uint256 internal constant P = 2_130_706_433;
    uint256 internal constant N = 76;

    uint256 internal constant ROOT = 0;
    uint256 internal constant NF = 8;
    uint256 internal constant CM_OUT = 24;
    uint256 internal constant PUB_ASSET = 48;
    uint256 internal constant PUBLIC_OUT = 54;
    uint256 internal constant CTX = 62;
    uint256 internal constant SCOPE = 70;
    uint256 internal constant REFUND = 75;

    uint256 internal constant N_IN = 2;
    uint256 internal constant N_OUT = 3;
    uint256 internal constant SCOPE_LIMBS = 5;
    uint256 internal constant DIGEST = 8;
    uint256 internal constant ASSET_LIMBS = 6;
    uint256 internal constant ASSET_LIMB_BITS = 27;
    uint256 internal constant SHARE_LIMBS = 8;
    uint256 internal constant SHARE_LIMB_BITS = 16;
    uint256 internal constant CTX_LIMBS = 8;
    uint256 internal constant CTX_LIMB_BITS = 30;
    uint256 internal constant ASSET_LIMB_MASK = 0x7ffffff;
    uint256 internal constant CTX_LIMB_MASK = 0x3fffffff;

    /// keccak domain tag of the transact context (seal_core::statement::CTX_TAG).
    bytes32 internal constant CTX_TAG = "seal/transact-ctx-hint";
    /// keccak domain tag of a pool's scope (seal_core::statement::SCOPE_TAG, SPEC §1.6).
    bytes32 internal constant SCOPE_TAG = "seal/scope";

    error NonCanonicalValue(uint256 index);
    error NonCanonicalLimb(uint256 index);

    /// Proof-bound transaction context matching seal_core::statement::TransactCtx.
    struct Ctx {
        address recipient;
        address relayer;
        uint256 fee;
        bytes32 actionHash;
        bytes32 memoHash;
        bytes32 hint;
        uint256 expiry;
    }

    // --- Decoding ---

    /// Check canonical field elements independently of the verifier before any tree insertion.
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

    function commitment(uint256[N] calldata pv, uint256 j) internal pure returns (bytes32) {
        return _digest(pv, CM_OUT + DIGEST * j);
    }

    /// Decode the position from six little-endian 27-bit limbs.
    /// The AIR does not range-check asset limbs, so this check prevents position aliases.
    function positionId(uint256[N] calldata pv) internal pure returns (uint256 id) {
        for (uint256 i = 0; i < ASSET_LIMBS; ++i) {
            uint256 limb = pv[PUB_ASSET + i];
            // forge-lint: disable-next-line
            if (limb >> ASSET_LIMB_BITS != 0) revert NonCanonicalLimb(PUB_ASSET + i);
            id |= limb << (ASSET_LIMB_BITS * i);
        }
    }

    /// Decode the share amount from eight little-endian 16-bit limbs.
    function publicOut(uint256[N] calldata pv) internal pure returns (uint256 shares) {
        for (uint256 i = 0; i < SHARE_LIMBS; ++i) {
            uint256 limb = pv[PUBLIC_OUT + i];
            // Every limb must fit before packing the amount.
            // forge-lint: disable-next-line
            if (limb >> SHARE_LIMB_BITS != 0) revert NonCanonicalLimb(PUBLIC_OUT + i);
            shares |= limb << (SHARE_LIMB_BITS * i);
        }
    }

    /// Check the proof binding to this chain, pool and transaction context.
    function ctxMatches(uint256[N] calldata pv, address pool, Ctx memory context) internal view returns (bool) {
        return ctxMatches(pv, ctx(pool, context));
    }

    /// Admission uses the context computed by the pool itself.
    function ctxMatches(uint256[N] calldata pv, uint256[CTX_LIMBS] memory expected) internal pure returns (bool) {
        for (uint256 i = 0; i < CTX_LIMBS; ++i) {
            if (pv[CTX + i] != expected[i]) return false;
        }
        return true;
    }

    /// Scope separates nullifiers across chains and pools (SPEC §1.6).
    function scopeMatches(uint256[N] calldata pv, address pool) internal view returns (bool) {
        uint256[SCOPE_LIMBS] memory expected = scope(pool);
        for (uint256 i = 0; i < SCOPE_LIMBS; ++i) {
            if (pv[SCOPE + i] != expected[i]) return false;
        }
        return true;
    }

    /// The AIR constrains this flag to zero or one.
    function refund(uint256[N] calldata pv) internal pure returns (bool) {
        return pv[REFUND] != 0;
    }

    // --- Encoding ---

    /// `h = keccak256(abi.encode(SCOPE_TAG, chainId, pool))`, `scope[i] = (h >> 30i) mod 2^30`,
    /// i < 5.
    function scope(address pool) internal view returns (uint256[SCOPE_LIMBS] memory limbs) {
        uint256 scopeHash = uint256(keccak256(abi.encode(SCOPE_TAG, block.chainid, pool)));
        for (uint256 i = 0; i < SCOPE_LIMBS; ++i) {
            limbs[i] = scopeHash & CTX_LIMB_MASK;
            scopeHash >>= CTX_LIMB_BITS;
        }
    }

    /// Take the low 240 bits of the domain-separated context hash as eight 30-bit limbs.
    function ctx(address pool, Ctx memory context) internal view returns (uint256[CTX_LIMBS] memory limbs) {
        uint256 contextHash = uint256(
            keccak256(
                abi.encode(
                    CTX_TAG,
                    block.chainid,
                    pool,
                    context.recipient,
                    context.relayer,
                    context.fee,
                    context.actionHash,
                    context.memoHash,
                    context.hint,
                    context.expiry
                )
            )
        );
        for (uint256 i = 0; i < CTX_LIMBS; ++i) {
            limbs[i] = contextHash & CTX_LIMB_MASK;
            contextHash >>= CTX_LIMB_BITS;
        }
    }

    /// Split a position into six little-endian 27-bit limbs (SPEC §1.3).
    function assetLimbs(uint256 id) internal pure returns (uint256[ASSET_LIMBS] memory limbs) {
        for (uint256 i = 0; i < ASSET_LIMBS; ++i) {
            limbs[i] = id & ASSET_LIMB_MASK;
            id >>= ASSET_LIMB_BITS;
        }
    }

    /// Pack a 128-bit share amount for the second commitment block (SPEC §1.3, §1.4).
    /// The least significant 16 bits occupy the first 32-bit lane.
    function shareDigest(uint256 shares) internal pure returns (bytes32 digest) {
        uint256 word = 0;
        for (uint256 i = 0; i < SHARE_LIMBS; ++i) {
            word = (word << 32) | (shares & 0xffff);
            shares >>= SHARE_LIMB_BITS;
        }
        digest = bytes32(word);
    }

    /// A precommitment packs eight canonical KoalaBear elements into a single word.
    function isCanonicalDigest(bytes32 digest) internal pure returns (bool) {
        for (uint256 i; i < DIGEST; ++i) {
            if (uint256(digest) & 0xffffffff >= P) return false;
            digest >>= 32;
        }
        return true;
    }

    /// Unpack a digest starting with the most significant 32 bits.
    function digestLimbs(bytes32 digest) internal pure returns (uint256[DIGEST] memory limbs) {
        for (uint256 i = 0; i < DIGEST; ++i) {
            limbs[i] = uint256(digest) >> 224;
            digest <<= 32;
        }
    }

    /// The statement a client proves, as typed fields.
    struct Statement {
        bytes32 root;
        bytes32[N_IN] nullifiers;
        bytes32[N_OUT] commitments;
        /// The AIR requires position zero when no shares leave the pool.
        uint256 pubPositionId;
        uint256 publicOut;
        /// Pending inputs are refunded (SPEC §1.7).
        bool refund;
    }

    /// Encode a statement and its binding to the pool on this chain.
    function encode(
        Statement memory statement,
        address pool,
        Ctx memory context
    ) internal view returns (uint256[N] memory pv) {
        _put(pv, ROOT, statement.root);
        for (uint256 i = 0; i < N_IN; ++i) {
            _put(pv, NF + DIGEST * i, statement.nullifiers[i]);
        }
        for (uint256 j = 0; j < N_OUT; ++j) {
            _put(pv, CM_OUT + DIGEST * j, statement.commitments[j]);
        }
        uint256[ASSET_LIMBS] memory asset = assetLimbs(statement.pubPositionId);
        for (uint256 i = 0; i < ASSET_LIMBS; ++i) {
            pv[PUB_ASSET + i] = asset[i];
        }
        for (uint256 i = 0; i < SHARE_LIMBS; ++i) {
            pv[PUBLIC_OUT + i] = (statement.publicOut >> (SHARE_LIMB_BITS * i)) & 0xffff;
        }
        uint256[CTX_LIMBS] memory contextLimbs = ctx(pool, context);
        for (uint256 i = 0; i < CTX_LIMBS; ++i) {
            pv[CTX + i] = contextLimbs[i];
        }
        uint256[SCOPE_LIMBS] memory scopeLimbs = scope(pool);
        for (uint256 i = 0; i < SCOPE_LIMBS; ++i) {
            pv[SCOPE + i] = scopeLimbs[i];
        }
        pv[REFUND] = statement.refund ? 1 : 0;
    }

    // --- Digest helpers ---

    function _digest(uint256[N] calldata pv, uint256 offset) private pure returns (bytes32 digest) {
        uint256 word = 0;
        for (uint256 i = 0; i < DIGEST; ++i) {
            word = (word << 32) | pv[offset + i];
        }
        digest = bytes32(word);
    }

    function _put(uint256[N] memory pv, uint256 offset, bytes32 digest) private pure {
        uint256[DIGEST] memory limbs = digestLimbs(digest);
        for (uint256 i = 0; i < DIGEST; ++i) {
            pv[offset + i] = limbs[i];
        }
    }
}
