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
    function consolidationValues(address feeRecipient, uint256 expiry) internal returns (uint256[93] memory values) {
        _put(values, ConsolidatePV.ROOT, pool.commitRoot());
        for (uint256 i = 0; i < 8; ++i) {
            _put(values, ConsolidatePV.NF + 8 * i, digest(nonce++));
        }
        _put(values, ConsolidatePV.CM_OUT, digest(nonce++));
        uint256[8] memory binding = pool.consolidateCtx(feeRecipient, MEMO, bytes32(0), expiry);
        for (uint256 i = 0; i < 8; ++i) {
            values[ConsolidatePV.CTX + i] = binding[i];
        }
        uint256[5] memory scope = TransactPV.scope(address(pool));
        for (uint256 i = 0; i < 5; ++i) {
            values[ConsolidatePV.SCOPE + i] = scope[i];
        }
    }

    function _put(uint256[93] memory values, uint256 offset, bytes32 digestWord) internal pure {
        uint256[8] memory limbs = TransactPV.digestLimbs(digestWord);
        for (uint256 i = 0; i < 8; ++i) {
            values[offset + i] = limbs[i];
        }
    }

    function _digest(uint256[93] memory values, uint256 offset) internal pure returns (bytes32 digestWord) {
        uint256 word;
        for (uint256 i = 0; i < 8; ++i) {
            word = (word << 32) | values[offset + i];
        }
        digestWord = bytes32(word);
    }

    function expiryTime() internal view returns (uint256) {
        return block.timestamp + 1 hours;
    }

    function setUp() public override {
        super.setUp();
        depositEth(alice, 1 ether);
    }

    function test_consolidate_spends_eight_and_appends_one() public {
        uint256[93] memory values = consolidationValues(address(0), expiryTime());
        uint256 leaves = pool.nextIndex();
        vm.expectEmit(address(pool));
        bytes32[8] memory nullifiers;
        for (uint256 i = 0; i < 8; ++i) {
            nullifiers[i] = _digest(values, ConsolidatePV.NF + 8 * i);
        }
        emit SealPool.Consolidate(nullifiers, _digest(values, ConsolidatePV.CM_OUT), leaves, MEMO, bytes32(0));
        pool.consolidate(hex"", values, address(0), MEMO, bytes32(0), expiryTime());
        assertEq(pool.nextIndex(), leaves + 1, "one leaf");
        for (uint256 i = 0; i < 8; ++i) {
            assertTrue(pool.nullifierSpent(nullifiers[i]), "nullifier stored");
        }
        // The new note is in the tree: a proof against the new root is accepted.
        pool.consolidate(
            hex"", consolidationValues(address(0), expiryTime()), address(0), MEMO, bytes32(0), expiryTime()
        );
    }

    function test_replay_reverts() public {
        uint256[93] memory values = consolidationValues(address(0), expiryTime());
        pool.consolidate(hex"", values, address(0), MEMO, bytes32(0), expiryTime());
        vm.expectRevert(SealPool.AlreadySpent.selector);
        pool.consolidate(hex"", values, address(0), MEMO, bytes32(0), expiryTime());
    }

    function test_any_spent_nullifier_reverts() public {
        uint256[93] memory a = consolidationValues(address(0), expiryTime());
        pool.consolidate(hex"", a, address(0), MEMO, bytes32(0), expiryTime());
        for (uint256 k = 0; k < 8; k += 7) {
            uint256[93] memory b = consolidationValues(address(0), expiryTime());
            for (uint256 j = 0; j < 8; ++j) {
                b[ConsolidatePV.NF + 8 * k + j] = a[ConsolidatePV.NF + 8 * (7 - k) + j];
            }
            vm.expectRevert(SealPool.AlreadySpent.selector);
            pool.consolidate(hex"", b, address(0), MEMO, bytes32(0), expiryTime());
        }
    }

    function test_duplicate_nullifier_in_one_proof_reverts() public {
        uint256[93] memory values = consolidationValues(address(0), expiryTime());
        for (uint256 j = 0; j < 8; ++j) {
            values[ConsolidatePV.NF + 8 * 5 + j] = values[ConsolidatePV.NF + 8 * 2 + j];
        }
        vm.expectRevert(SealPool.AlreadySpent.selector);
        pool.consolidate(hex"", values, address(0), MEMO, bytes32(0), expiryTime());
    }

    function test_relayer_is_bound_in_context() public {
        uint256[93] memory values = consolidationValues(relayer, expiryTime());
        vm.expectRevert(SealPool.ContextMismatch.selector);
        pool.consolidate(hex"", values, address(0), MEMO, bytes32(0), expiryTime());
        pool.consolidate(hex"", values, relayer, MEMO, bytes32(0), expiryTime());
    }

    function test_ctx_binds_memo_expiry_and_zero_fields() public {
        uint256 e = expiryTime();
        uint256[93] memory values = consolidationValues(address(0), e);
        vm.expectRevert(SealPool.ContextMismatch.selector);
        pool.consolidate(hex"", values, address(0), keccak256("other"), bytes32(0), e);
        vm.expectRevert(SealPool.ContextMismatch.selector);
        pool.consolidate(hex"", values, address(0), MEMO, bytes32(0), e + 1);
        vm.expectRevert(SealPool.ContextMismatch.selector);
        pool.consolidate(hex"", values, address(0), MEMO, keccak256("changed hint"), e);
        // A transact-style ctx with a recipient, fee or action is not a consolidation's.
        uint256[8] memory t =
            pool.transactCtx(alice, address(0), 0, bytes32(0), MEMO, bytes32(0), e);
        for (uint256 i = 0; i < 8; ++i) {
            values[ConsolidatePV.CTX + i] = t[i];
        }
        vm.expectRevert(SealPool.ContextMismatch.selector);
        pool.consolidate(hex"", values, address(0), MEMO, bytes32(0), e);
    }

    function test_expired_reverts() public {
        // A literal, not block.timestamp (via-IR may read it again after the warp).
        uint256 e = 1_000_000;
        vm.warp(e);
        uint256[93] memory values = consolidationValues(address(0), e);
        vm.warp(e + 1);
        vm.expectRevert(SealPool.Expired.selector);
        pool.consolidate(hex"", values, address(0), MEMO, bytes32(0), e);
    }

    function test_unknown_root_reverts() public {
        uint256[93] memory values = consolidationValues(address(0), expiryTime());
        _put(values, ConsolidatePV.ROOT, digest(999));
        vm.expectRevert(SealPool.UnknownRoot.selector);
        pool.consolidate(hex"", values, address(0), MEMO, bytes32(0), expiryTime());
    }

    function test_non_canonical_value_reverts() public {
        uint256[93] memory values = consolidationValues(address(0), expiryTime());
        values[ConsolidatePV.CM_OUT] = ConsolidatePV.P;
        vm.expectRevert(
            abi.encodeWithSelector(ConsolidatePV.NonCanonicalValue.selector, ConsolidatePV.CM_OUT)
        );
        pool.consolidate(hex"", values, address(0), MEMO, bytes32(0), expiryTime());
    }

    function test_rejected_proof_reverts() public {
        uint256[93] memory values = consolidationValues(address(0), expiryTime());
        consolidationVerifier.setAccept(false);
        vm.expectRevert(abi.encodeWithSelector(MockConsolidateVerifier.VerifyFailed.selector, 0));
        pool.consolidate(hex"", values, address(0), MEMO, bytes32(0), expiryTime());
        SealPool targetPool = new SealPool(
            verifier,
            hasher,
            IAaveV3(address(0)),
            IWETH(address(0)),
            NO_BATCH,
            new FalseConsolidateVerifier(),
            manager
        );
        values = consolidationValues(address(0), expiryTime());
        _put(values, ConsolidatePV.ROOT, targetPool.commitRoot());
        uint256[8] memory c = targetPool.consolidateCtx(address(0), MEMO, bytes32(0), expiryTime());
        for (uint256 i = 0; i < 8; ++i) {
            values[ConsolidatePV.CTX + i] = c[i];
        }
        uint256[5] memory scope = TransactPV.scope(address(targetPool));
        for (uint256 i = 0; i < 5; ++i) {
            values[ConsolidatePV.SCOPE + i] = scope[i];
        }
        vm.expectRevert(SealPool.InvalidProof.selector);
        targetPool.consolidate(hex"", values, address(0), MEMO, bytes32(0), expiryTime());
    }

    function test_disabled_without_verifier() public {
        SealPool targetPool = new SealPool(
            verifier,
            hasher,
            IAaveV3(address(0)),
            IWETH(address(0)),
            NO_BATCH,
            NO_CONSOLIDATE,
            manager
        );
        uint256[93] memory values;
        vm.expectRevert(SealPool.ConsolidateDisabled.selector);
        targetPool.consolidate(hex"", values, address(0), MEMO, bytes32(0), expiryTime());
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
