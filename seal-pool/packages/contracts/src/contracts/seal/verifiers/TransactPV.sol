// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title The public values of a TransactAir<2, 3> proof and its context (docs/SPEC.md §2.2)
/// @notice The one place that knows the layout. SealPool (direct path) and the batch path read
/// the 76 values only through this library, so a layout change is an edit here.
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
/// | 75     | refund         | 1: pending inputs are refunded (§1.7), 0/1   |
///
/// Digests (root, nf, cmOut) are 8 limbs; on chain a digest is a bytes32 with limb 0 in the
/// top 32 bits (docs/SPEC.md §0.3). Every value is a canonical KoalaBear element (< P).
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

    /// What a proof is bound to besides its statement (seal_core::statement::TransactCtx).
    struct Ctx {
        address recipient;
        address relayer;
        uint256 fee;
        bytes32 actionHash;
        bytes32 memoHash;
        bytes32 hint;
        uint256 expiry;
    }

    // ---------------------------------------------------------------- decoding

    /// Reverts unless every value is < P (the real verifier rejects them too; checked here so the
    /// pool never inserts a non-canonical leaf, whatever the verifier).
    function checkCanonical(uint256[N] calldata pv) internal pure {
        for (uint256 i = 0; i < N; ++i) {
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

    /// `positionId = Σ pubAsset[m] << 27m` (0 when publicOut = 0). Reverts on a limb ≥ 2^27,
    /// which no deposit can produce (the AIR does not range-check asset limbs, §2.2).
    function positionId(uint256[N] calldata pv) internal pure returns (uint256 id) {
        for (uint256 m = 0; m < ASSET_LIMBS; ++m) {
            uint256 l = pv[PUB_ASSET + m];
            if (l >> ASSET_LIMB_BITS != 0) revert NonCanonicalLimb(PUB_ASSET + m);
            id |= l << (ASSET_LIMB_BITS * m);
        }
    }

    /// `publicOut = Σ publicOut[k] << 16k`. Reverts on a limb ≥ 2^16 (the AIR range-checks them).
    function publicOut(uint256[N] calldata pv) internal pure returns (uint256 shares) {
        for (uint256 k = 0; k < SHARE_LIMBS; ++k) {
            uint256 l = pv[PUBLIC_OUT + k];
            if (l >> SHARE_LIMB_BITS != 0) revert NonCanonicalLimb(PUBLIC_OUT + k);
            shares |= l << (SHARE_LIMB_BITS * k);
        }
    }

    /// True iff `pv`'s ctx limbs are those of `c` for this chain and `pool`.
    function ctxMatches(uint256[N] calldata pv, address pool, Ctx memory c) internal view returns (bool) {
        uint256[CTX_LIMBS] memory want = ctx(pool, c);
        for (uint256 i = 0; i < CTX_LIMBS; ++i) {
            if (pv[CTX + i] != want[i]) return false;
        }
        return true;
    }

    /// True iff `pv`'s scope limbs are this chain's and `pool`'s: a nullifier is then unique to
    /// this pool (SPEC §1.6).
    function scopeMatches(uint256[N] calldata pv, address pool) internal view returns (bool) {
        uint256[SCOPE_LIMBS] memory want = scope(pool);
        for (uint256 i = 0; i < SCOPE_LIMBS; ++i) {
            if (pv[SCOPE + i] != want[i]) return false;
        }
        return true;
    }

    /// The public `refund` bit (the AIR forces 0 or 1; anything else is not a valid proof).
    function refund(uint256[N] calldata pv) internal pure returns (bool) {
        return pv[REFUND] != 0;
    }

    // ---------------------------------------------------------------- encoding

    /// `h = keccak256(abi.encode(SCOPE_TAG, chainId, pool))`, `scope[i] = (h >> 30i) mod 2^30`,
    /// i < 5.
    function scope(address pool) internal view returns (uint256[SCOPE_LIMBS] memory limbs) {
        uint256 h = uint256(keccak256(abi.encode(SCOPE_TAG, block.chainid, pool)));
        for (uint256 i = 0; i < SCOPE_LIMBS; ++i) {
            limbs[i] = (h >> (CTX_LIMB_BITS * i)) & CTX_LIMB_MASK;
        }
    }

    /// `h = keccak256(abi.encode(CTX_TAG, chainId, pool, recipient, relayer, fee, actionHash,
    /// memoHash, hint, expiry))`, `ctx[i] = (h >> 30i) mod 2^30`.
    function ctx(address pool, Ctx memory c) internal view returns (uint256[CTX_LIMBS] memory limbs) {
        uint256 h = uint256(
            keccak256(
                abi.encode(
                    CTX_TAG,
                    block.chainid,
                    pool,
                    c.recipient,
                    c.relayer,
                    c.fee,
                    c.actionHash,
                    c.memoHash,
                    c.hint,
                    c.expiry
                )
            )
        );
        for (uint256 i = 0; i < CTX_LIMBS; ++i) {
            limbs[i] = (h >> (CTX_LIMB_BITS * i)) & CTX_LIMB_MASK;
        }
    }

    /// `asset[m] = (positionId >> 27m) mod 2^27` (SPEC §1.3; positionId = token | mode << 160).
    function assetLimbs(uint256 id) internal pure returns (uint256[ASSET_LIMBS] memory a) {
        for (uint256 m = 0; m < ASSET_LIMBS; ++m) {
            a[m] = (id >> (ASSET_LIMB_BITS * m)) & ASSET_LIMB_MASK;
        }
    }

    /// `shares[k] = (shares >> 16k) mod 2^16` as a digest word (limb 0 in the top 32 bits), the
    /// second block of a note commitment (SPEC §1.3, §1.4). `shares` < 2^128.
    function shareDigest(uint256 shares) internal pure returns (bytes32 d) {
        uint256 x;
        for (uint256 k = 0; k < SHARE_LIMBS; ++k) {
            x |= ((shares >> (SHARE_LIMB_BITS * k)) & 0xffff) << (32 * (DIGEST - 1 - k));
        }
        d = bytes32(x);
    }

    /// The 8 limbs of a digest word, limb 0 first.
    function digestLimbs(bytes32 d) internal pure returns (uint256[DIGEST] memory l) {
        for (uint256 i = 0; i < DIGEST; ++i) {
            l[i] = (uint256(d) >> (32 * (DIGEST - 1 - i))) & 0xffffffff;
        }
    }

    /// The statement a client proves, as typed fields.
    struct Statement {
        bytes32 root;
        bytes32[N_IN] nf;
        bytes32[N_OUT] cmOut;
        /// 0 unless publicOut != 0 (the AIR forces pubAsset = 0 then).
        uint256 pubPositionId;
        uint256 publicOut;
        /// Pending inputs are refunded (SPEC §1.7).
        bool refund;
    }

    /// The 76 public values of `s` with the ctx of `c` and the scope of `pool` on this chain.
    function encode(Statement memory s, address pool, Ctx memory c) internal view returns (uint256[N] memory pv) {
        _put(pv, ROOT, s.root);
        for (uint256 i = 0; i < N_IN; ++i) {
            _put(pv, NF + DIGEST * i, s.nf[i]);
        }
        for (uint256 j = 0; j < N_OUT; ++j) {
            _put(pv, CM_OUT + DIGEST * j, s.cmOut[j]);
        }
        uint256[ASSET_LIMBS] memory a = assetLimbs(s.pubPositionId);
        for (uint256 m = 0; m < ASSET_LIMBS; ++m) {
            pv[PUB_ASSET + m] = a[m];
        }
        for (uint256 k = 0; k < SHARE_LIMBS; ++k) {
            pv[PUBLIC_OUT + k] = (s.publicOut >> (SHARE_LIMB_BITS * k)) & 0xffff;
        }
        uint256[CTX_LIMBS] memory cx = ctx(pool, c);
        for (uint256 i = 0; i < CTX_LIMBS; ++i) {
            pv[CTX + i] = cx[i];
        }
        uint256[SCOPE_LIMBS] memory sc = scope(pool);
        for (uint256 i = 0; i < SCOPE_LIMBS; ++i) {
            pv[SCOPE + i] = sc[i];
        }
        pv[REFUND] = s.refund ? 1 : 0;
    }

    // ---------------------------------------------------------------- private

    function _digest(uint256[N] calldata pv, uint256 at) private pure returns (bytes32 d) {
        uint256 x;
        for (uint256 i = 0; i < DIGEST; ++i) {
            x = (x << 32) | pv[at + i];
        }
        d = bytes32(x);
    }

    function _put(uint256[N] memory pv, uint256 at, bytes32 d) private pure {
        uint256[DIGEST] memory l = digestLimbs(d);
        for (uint256 i = 0; i < DIGEST; ++i) {
            pv[at + i] = l[i];
        }
    }
}
