// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { AdapterBase } from "./AdapterBase.sol";
import { SealPool } from "../../src/contracts/seal/pool/SealPool.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";
import { IntentAdapter, Intent } from "../../src/contracts/seal/adapters/IntentAdapter.sol";

/// Several open orders of one owner (SPEC §4.3, "Several open orders", issue #15). Each intent
/// spends its own input notes, so the orders settle, cancel and expire independently, and
/// nullifiers stop two orders from selling the same note.
contract IntentAdapterOrdersTest is AdapterBase {
    uint256 internal sellB;
    uint256 internal buyA;

    function setUp() public override {
        super.setUp();
        sellB = idle(address(tokenB));
        buyA = idle(address(token));
        // The owner first splits her funds into order-sized notes (here: three deposits).
        for (uint256 k = 0; k < 3; ++k) {
            depositB(alice, 10e18);
        }
    }

    /// Alice sells 10 B for at least `floor` A, from a note of her own (fresh nullifiers).
    function order(uint128 floor) internal returns (Intent memory) {
        return intentOf(terms(sellB, 10e18, buyA, floor, floor));
    }

    /// The public values two proofs share (other than the pool's own fields: root, the sold
    /// position and amount, the adapter as recipient), as a count of equal 8-limb fields.
    function sharedFields(Intent memory a, Intent memory b) internal pure returns (uint256 n) {
        // Nullifiers (8..23), output commitments (24..47) and ctx (CTX..CTX+7).
        uint256[3] memory starts = [uint256(8), 24, TransactPV.CTX];
        uint256[3] memory counts = [uint256(2), 3, 1];
        for (uint256 g = 0; g < 3; ++g) {
            for (uint256 k = 0; k < counts[g]; ++k) {
                bool same = true;
                for (uint256 i = 0; i < 8; ++i) {
                    uint256 offset = starts[g] + 8 * k + i;
                    if (a.pv[offset] != b.pv[offset]) same = false;
                }
                if (same) ++n;
            }
        }
    }

    function test_three_orders_settle_independently() public {
        Intent memory filled = order(20e18);
        Intent memory cancelled = order(21e18);
        Intent memory expiring = order(22e18);
        bytes32[3] memory ids = [
            intents.intentHash(filled.terms),
            intents.intentHash(cancelled.terms),
            intents.intentHash(expiring.terms)
        ];
        // Nothing public links them: distinct intent hashes, nullifiers, outputs, ctx and
        // receiving notes.
        assertTrue(ids[0] != ids[1] && ids[1] != ids[2] && ids[0] != ids[2]);
        assertEq(sharedFields(filled, cancelled), 0);
        assertEq(sharedFields(cancelled, expiring), 0);
        assertEq(sharedFields(filled, expiring), 0);
        assertTrue(filled.terms.receivePrecommitment != cancelled.terms.receivePrecommitment);
        assertTrue(cancelled.terms.receivePrecommitment != expiring.terms.receivePrecommitment);

        // 1. Fill one.
        token.mint(solver, 20e18);
        vm.prank(solver);
        intents.fill(one(filled), "");
        assertTrue(pool.nullifierSpent(nfOf(filled.pv, 0)));
        assertEq(pool.totalShares(buyA), 20e18);
        // The other two are untouched and still valid.
        intents.validate(cancelled);
        intents.validate(expiring);

        // 2. Cancel one by spending its input note in a plain transfer.
        TransactPV.Statement memory s = stmt(0, 0);
        s.nullifiers[0] = nfOf(cancelled.pv, 0);
        TransactPV.Ctx memory c = ctxOf(address(0), address(0), 0);
        send(pvOf(s, c), c);
        vm.expectRevert(IntentAdapter.NullifierSpent.selector);
        intents.validate(cancelled);
        token.mint(solver, 21e18);
        vm.prank(solver);
        vm.expectRevert(SealPool.AlreadySpent.selector);
        intents.fill(one(cancelled), "");
        // The third is still valid.
        intents.validate(expiring);

        // 3. Let one expire: nothing of it was spent, its note stays the owner's.
        vm.warp(expiring.terms.expiresAt + 1);
        vm.expectRevert(abi.encodeWithSelector(IntentAdapter.IntentExpired.selector, ids[2]));
        intents.validate(expiring);
        token.mint(solver, 22e18);
        vm.prank(solver);
        vm.expectRevert(abi.encodeWithSelector(IntentAdapter.IntentExpired.selector, ids[2]));
        intents.fill(one(expiring), "");
        assertFalse(pool.nullifierSpent(nfOf(expiring.pv, 0)));
        assertFalse(pool.nullifierSpent(nfOf(expiring.pv, 1)));
        assertEq(pool.totalShares(sellB), 20e18);
        assertEq(tokenB.balanceOf(solver), 10e18);
    }

    function test_two_orders_filled_in_one_call() public {
        Intent memory a = order(20e18);
        Intent memory b = order(25e18);
        token.mint(solver, 45e18);
        vm.prank(solver);
        intents.fill(two(a, b), "");
        assertEq(tokenB.balanceOf(solver), 20e18);
        assertEq(token.balanceOf(solver), 0);
        assertEq(pool.totalShares(buyA), 45e18);
        assertEq(pool.totalShares(sellB), 10e18);
        assertTrue(pool.nullifierSpent(nfOf(a.pv, 0)) && pool.nullifierSpent(nfOf(b.pv, 0)));
    }

    /// Two intents over the same note: the first fill spends it, so the second can never run.
    function test_orders_sharing_a_note_fill_once() public {
        Intent memory a = order(20e18);
        Intent memory b = order(20e18);
        b.pv = sameInput(b, a);
        token.mint(solver, 40e18);
        vm.prank(solver);
        intents.fill(one(a), "");
        vm.expectRevert(IntentAdapter.NullifierSpent.selector);
        intents.validate(b);
        vm.prank(solver);
        vm.expectRevert(SealPool.AlreadySpent.selector);
        intents.fill(one(b), "");
        assertEq(pool.totalShares(buyA), 20e18);
        assertEq(tokenB.balanceOf(solver), 10e18);
    }

    /// The same, submitted together: the whole call reverts and neither order is filled.
    function test_orders_sharing_a_note_in_one_call_revert() public {
        Intent memory a = order(20e18);
        Intent memory b = order(20e18);
        b.pv = sameInput(b, a);
        token.mint(solver, 40e18);
        vm.prank(solver);
        vm.expectRevert(SealPool.AlreadySpent.selector);
        intents.fill(two(a, b), "");
        assertFalse(pool.nullifierSpent(nfOf(a.pv, 0)));
        assertEq(tokenB.balanceOf(solver), 0);
    }

    /// `b`'s public values re-proved over `a`'s first input note (its nullifier 0).
    function sameInput(Intent memory b, Intent memory a)
        internal
        view
        returns (uint256[76] memory)
    {
        TransactPV.Statement memory s;
        s.root = pool.currentRoot();
        s.nullifiers[0] = nfOf(a.pv, 0);
        s.nullifiers[1] = nfOf(b.pv, 1);
        s.commitments[0] = digest(uint256(keccak256(abi.encode(b.terms.nonce, 0))));
        s.commitments[1] = digest(uint256(keccak256(abi.encode(b.terms.nonce, 1))));
        s.commitments[2] = digest(uint256(keccak256(abi.encode(b.terms.nonce, 2))));
        s.pubPositionId = sellB;
        s.publicOut = b.terms.sellShares;
        TransactPV.Ctx memory c = TransactPV.Ctx(
            address(intents),
            address(0),
            0,
            intents.intentHash(b.terms),
            b.memoHash,
            b.hint,
            b.terms.expiresAt
        );
        return pvOf(s, c);
    }
}
