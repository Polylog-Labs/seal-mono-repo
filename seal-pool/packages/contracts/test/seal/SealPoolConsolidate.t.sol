// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { SealPool, IWETH } from "../../src/contracts/seal/pool/SealPool.sol";
import { IAaveV3 } from "../../src/contracts/seal/pool/IAaveV3.sol";
import { IConsolidateVerifier } from "../../src/contracts/seal/verifiers/IConsolidateVerifier.sol";
import { ConsolidatePV } from "../../src/contracts/seal/verifiers/ConsolidatePV.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";
import { SealPoolBase } from "./SealPoolBase.sol";
import {
    MockConsolidateVerifier,
    FalseConsolidateVerifier
} from "./mocks/MockConsolidateVerifier.sol";

/// SealPool.consolidate's rules over the mock verifier (SPEC §6.10): root, ctx (relayer,
/// memo, expiry; recipient, fee and actionHash 0), the 8 nullifiers, the leaf and the event.
contract SealPoolConsolidateTest is SealPoolBase {
    bytes32 internal constant MEMO = keccak256("memo");

    /// Public values with fresh nullifiers and output against the committed current root.
    function cpv(address rel, uint256 expiry) internal returns (uint256[173] memory pv) {
        _put(pv, ConsolidatePV.ROOT, pool.commitRoot());
        for (uint256 i = 0; i < 8; ++i) {
            _put(pv, ConsolidatePV.NF + 16 * i, digest(nonce++));
        }
        _put(pv, ConsolidatePV.CM_OUT, digest(nonce++));
        uint256[8] memory c = pool.consolidateCtx(rel, MEMO, bytes32(0), expiry);
        for (uint256 i = 0; i < 8; ++i) {
            pv[ConsolidatePV.CTX + i] = c[i];
        }
        uint256[5] memory sc = TransactPV.scope(address(pool));
        for (uint256 i = 0; i < 5; ++i) {
            pv[ConsolidatePV.SCOPE + i] = sc[i];
        }
    }

    function _put(uint256[173] memory pv, uint256 at, bytes32 d) internal pure {
        uint256[16] memory l = TransactPV.digestLimbs(d);
        for (uint256 i = 0; i < 16; ++i) {
            pv[at + i] = l[i];
        }
    }

    function _digest(uint256[173] memory pv, uint256 at) internal pure returns (bytes32 d) {
        uint256 x;
        for (uint256 i = 0; i < 16; ++i) {
            uint256 limb = pv[at + i];
            x = (x << 16) | ((limb & 255) << 8) | (limb >> 8);
        }
        d = bytes32(x);
    }

    function exp() internal view returns (uint256) {
        return block.timestamp + 1 hours;
    }

    function setUp() public override {
        super.setUp();
        depositEth(alice, 1 ether);
    }

    function test_consolidate_spends_eight_and_appends_one() public {
        uint256[173] memory pv = cpv(address(0), exp());
        uint256 leaves = pool.nextIndex();
        vm.expectEmit(address(pool));
        bytes32[8] memory nf;
        for (uint256 i = 0; i < 8; ++i) {
            nf[i] = _digest(pv, ConsolidatePV.NF + 16 * i);
        }
        emit SealPool.Consolidate(nf, _digest(pv, ConsolidatePV.CM_OUT), leaves, MEMO, bytes32(0));
        pool.consolidate(hex"", pv, address(0), MEMO, bytes32(0), exp());
        assertEq(pool.nextIndex(), leaves + 1, "one leaf");
        for (uint256 i = 0; i < 8; ++i) {
            assertTrue(pool.nullifierSpent(nf[i]), "nullifier stored");
        }
        // The new note is in the tree: a proof against the new root is accepted.
        pool.consolidate(hex"", cpv(address(0), exp()), address(0), MEMO, bytes32(0), exp());
    }

    function test_replay_reverts() public {
        uint256[173] memory pv = cpv(address(0), exp());
        pool.consolidate(hex"", pv, address(0), MEMO, bytes32(0), exp());
        vm.expectRevert(SealPool.AlreadySpent.selector);
        pool.consolidate(hex"", pv, address(0), MEMO, bytes32(0), exp());
    }

    function test_any_spent_nullifier_reverts() public {
        uint256[173] memory a = cpv(address(0), exp());
        pool.consolidate(hex"", a, address(0), MEMO, bytes32(0), exp());
        for (uint256 k = 0; k < 8; k += 7) {
            uint256[173] memory b = cpv(address(0), exp());
            for (uint256 j = 0; j < 16; ++j) {
                b[ConsolidatePV.NF + 16 * k + j] = a[ConsolidatePV.NF + 16 * (7 - k) + j];
            }
            vm.expectRevert(SealPool.AlreadySpent.selector);
            pool.consolidate(hex"", b, address(0), MEMO, bytes32(0), exp());
        }
    }

    function test_duplicate_nullifier_in_one_proof_reverts() public {
        uint256[173] memory pv = cpv(address(0), exp());
        for (uint256 j = 0; j < 16; ++j) {
            pv[ConsolidatePV.NF + 16 * 5 + j] = pv[ConsolidatePV.NF + 16 * 2 + j];
        }
        vm.expectRevert(SealPool.AlreadySpent.selector);
        pool.consolidate(hex"", pv, address(0), MEMO, bytes32(0), exp());
    }

    function test_relayer_is_bound_in_context() public {
        uint256[173] memory pv = cpv(relayer, exp());
        vm.expectRevert(SealPool.ContextMismatch.selector);
        pool.consolidate(hex"", pv, address(0), MEMO, bytes32(0), exp());
        pool.consolidate(hex"", pv, relayer, MEMO, bytes32(0), exp());
    }

    function test_ctx_binds_memo_expiry_and_zero_fields() public {
        uint256 e = exp();
        uint256[173] memory pv = cpv(address(0), e);
        vm.expectRevert(SealPool.ContextMismatch.selector);
        pool.consolidate(hex"", pv, address(0), keccak256("other"), bytes32(0), e);
        vm.expectRevert(SealPool.ContextMismatch.selector);
        pool.consolidate(hex"", pv, address(0), MEMO, bytes32(0), e + 1);
        vm.expectRevert(SealPool.ContextMismatch.selector);
        pool.consolidate(hex"", pv, address(0), MEMO, keccak256("changed hint"), e);
        // A transact-style ctx with a recipient, fee or action is not a consolidation's.
        uint256[8] memory t =
            pool.transactCtx(alice, address(0), 0, bytes32(0), MEMO, bytes32(0), e);
        for (uint256 i = 0; i < 8; ++i) {
            pv[ConsolidatePV.CTX + i] = t[i];
        }
        vm.expectRevert(SealPool.ContextMismatch.selector);
        pool.consolidate(hex"", pv, address(0), MEMO, bytes32(0), e);
    }

    function test_expired_reverts() public {
        // A literal, not block.timestamp (via-IR may read it again after the warp).
        uint256 e = 1_000_000;
        vm.warp(e);
        uint256[173] memory pv = cpv(address(0), e);
        vm.warp(e + 1);
        vm.expectRevert(SealPool.Expired.selector);
        pool.consolidate(hex"", pv, address(0), MEMO, bytes32(0), e);
    }

    function test_unknown_root_reverts() public {
        uint256[173] memory pv = cpv(address(0), exp());
        _put(pv, ConsolidatePV.ROOT, digest(999));
        vm.expectRevert(SealPool.UnknownRoot.selector);
        pool.consolidate(hex"", pv, address(0), MEMO, bytes32(0), exp());
    }

    function test_non_canonical_value_reverts() public {
        uint256[173] memory pv = cpv(address(0), exp());
        pv[ConsolidatePV.CM_OUT] = ConsolidatePV.P;
        vm.expectRevert(
            abi.encodeWithSelector(ConsolidatePV.NonCanonicalValue.selector, ConsolidatePV.CM_OUT)
        );
        pool.consolidate(hex"", pv, address(0), MEMO, bytes32(0), exp());
    }

    function test_rejected_proof_reverts() public {
        uint256[173] memory pv = cpv(address(0), exp());
        cverifier.setAccept(false);
        vm.expectRevert(abi.encodeWithSelector(MockConsolidateVerifier.VerifyFailed.selector, 0));
        pool.consolidate(hex"", pv, address(0), MEMO, bytes32(0), exp());
        SealPool p = new SealPool(
            verifier,
            hasher,
            IAaveV3(address(0)),
            IWETH(address(0)),
            NO_BATCH,
            new FalseConsolidateVerifier(),
            manager
        );
        pv = cpv(address(0), exp());
        _put(pv, ConsolidatePV.ROOT, p.commitRoot());
        uint256[8] memory c = p.consolidateCtx(address(0), MEMO, bytes32(0), exp());
        for (uint256 i = 0; i < 8; ++i) {
            pv[ConsolidatePV.CTX + i] = c[i];
        }
        uint256[5] memory sc = TransactPV.scope(address(p));
        for (uint256 i = 0; i < 5; ++i) {
            pv[ConsolidatePV.SCOPE + i] = sc[i];
        }
        vm.expectRevert(SealPool.InvalidProof.selector);
        p.consolidate(hex"", pv, address(0), MEMO, bytes32(0), exp());
    }

    function test_disabled_without_verifier() public {
        SealPool p = new SealPool(
            verifier,
            hasher,
            IAaveV3(address(0)),
            IWETH(address(0)),
            NO_BATCH,
            NO_CONSOLIDATE,
            manager
        );
        uint256[173] memory pv;
        vm.expectRevert(SealPool.ConsolidateDisabled.selector);
        p.consolidate(hex"", pv, address(0), MEMO, bytes32(0), exp());
        vm.expectRevert(SealPool.NoCode.selector);
        new SealPool(
            verifier,
            hasher,
            IAaveV3(address(0)),
            IWETH(address(0)),
            NO_BATCH,
            IConsolidateVerifier(address(0xbeef)),
            manager
        );
    }
}
