// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { AdapterBase } from "./AdapterBase.sol";
import { SealPool } from "../../src/contracts/seal/pool/SealPool.sol";
import { RfqCalldata } from "../../src/contracts/seal/settlement/RfqCalldata.sol";
import { RfqAdapter } from "../../src/contracts/seal/adapters/RfqAdapter.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";

/// Alice (maker) pays 10 B to Bob's pre; Bob (taker) pays 20 A to Alice's pre.
contract RfqAdapterTest is AdapterBase {
    RfqAdapter.Terms internal tr;

    function setUp() public override {
        super.setUp();
        depositB(alice, 10e18);
        depositToken(bob, 20e18, 0);
        tr = tradeTerms();
    }

    function makerLeg() internal returns (RfqAdapter.Leg memory) {
        return legOf(tr.takerNote, tr, 0, 0, address(0));
    }

    function takerLeg() internal returns (RfqAdapter.Leg memory) {
        return legOf(tr.makerNote, tr, 0, 0, address(0));
    }

    function _spent(RfqAdapter.Leg memory l) internal view returns (bool) {
        return pool.nullifierSpent(nfOf(l.pv, 0)) && pool.nullifierSpent(nfOf(l.pv, 1));
    }

    function test_settle() public {
        RfqAdapter.Leg memory m = makerLeg();
        RfqAdapter.Leg memory t = takerLeg();
        uint256 before = pool.nextIndex();
        bytes32 h = rfq.tradeHash(tr.makerNote, tr.takerNote, tr.deadline, tr.nonce);
        vm.expectEmit(address(rfq));
        emit RfqAdapter.RfqSettled(h, tr.makerNote, tr.takerNote);
        vm.prank(relayer);
        assertEq(rfq.settle(m, t, tr), h);
        assertTrue(_spent(m) && _spent(t));
        assertEq(pool.nextIndex(), before + 6);
        // No tokens move.
        assertEq(token.balanceOf(address(pool)), 20e18);
        assertEq(tokenB.balanceOf(address(pool)), 10e18);
        assertEq(token.balanceOf(address(rfq)) + tokenB.balanceOf(address(rfq)), 0);
    }

    function test_stagedCalldataSettlesBothLegs() public {
        RfqCalldata transport = new RfqCalldata(rfq);
        RfqAdapter.Leg memory maker = makerLeg();
        RfqAdapter.Leg memory taker = takerLeg();
        bytes memory input = abi.encodeCall(rfq.settle, (maker, taker, tr));
        bytes memory prefix = new bytes(400);
        bytes memory tail = new bytes(input.length - prefix.length);
        for (uint256 i; i < prefix.length; ++i) prefix[i] = input[i];
        for (uint256 i; i < tail.length; ++i) tail[i] = input[prefix.length + i];
        address[] memory pages = new address[](1);
        pages[0] = transport.publish(prefix);
        assertFalse(_spent(maker));
        assertFalse(_spent(taker));
        vm.expectEmit(address(rfq));
        emit RfqAdapter.RfqSettled(rfq.tradeHash(tr.makerNote, tr.takerNote, tr.deadline, tr.nonce), tr.makerNote, tr.takerNote);
        transport.settle(pages, tail);
        assertTrue(_spent(maker) && _spent(taker));
    }

    function test_mismatched_note() public {
        RfqAdapter.Leg memory t = takerLeg();
        // The maker's output is not the agreed note for the taker.
        RfqAdapter.Leg memory m = legOf(digest(999), tr, 0, 0, address(0));
        vm.expectRevert(RfqAdapter.NoteMismatch.selector);
        rfq.settle(m, t, tr);
        // Legs swapped (each pays itself): the convention is checked.
        m = makerLeg();
        vm.expectRevert(RfqAdapter.NoteMismatch.selector);
        rfq.settle(t, m, tr);
        RfqAdapter.Terms memory same = tr;
        same.makerNote = same.takerNote;
        vm.expectRevert(RfqAdapter.SameNote.selector);
        rfq.settle(m, t, same);
    }

    function test_past_deadline() public {
        RfqAdapter.Leg memory m = makerLeg();
        RfqAdapter.Leg memory t = takerLeg();
        vm.warp(tr.deadline + 1);
        vm.expectRevert(RfqAdapter.TradeExpired.selector);
        rfq.settle(m, t, tr);
    }

    function test_leg_reused_with_other_trade() public {
        RfqAdapter.Leg memory m = makerLeg();
        RfqAdapter.Terms memory other = tr;
        other.nonce = bytes32(uint256(0xbeef));
        RfqAdapter.Leg memory t = legOf(other.makerNote, other, 0, 0, address(0));
        vm.expectRevert(SealPool.ContextMismatch.selector);
        rfq.settle(m, t, other);
        // Taker leg bound to another deadline: the maker leg ran first and is rolled back.
        other = tr;
        other.deadline = tr.deadline + 1;
        t = legOf(tr.makerNote, other, 0, 0, address(0));
        vm.expectRevert(SealPool.ContextMismatch.selector);
        rfq.settle(m, t, tr);
        assertFalse(pool.nullifierSpent(nfOf(m.pv, 0)));
    }

    function test_nullifier_already_spent() public {
        RfqAdapter.Leg memory m = makerLeg();
        RfqAdapter.Leg memory t = takerLeg();
        // The maker spends an input elsewhere (this is also how a party backs out).
        _spendNullifier(nfOf(m.pv, 1));
        vm.expectRevert(abi.encodeWithSelector(RfqAdapter.AlreadySpent.selector, nfOf(m.pv, 1)));
        rfq.settle(m, t, tr);
    }

    function test_nullifier_shared_across_legs() public {
        RfqAdapter.Leg memory m = makerLeg();
        RfqAdapter.Leg memory t = takerLeg();
        // Same nf in both legs: limbs 8..15 of the taker's pv copied from the maker's.
        for (uint256 i = 0; i < 8; ++i) {
            t.pv[8 + i] = m.pv[8 + i];
        }
        vm.expectRevert(abi.encodeWithSelector(RfqAdapter.AlreadySpent.selector, nfOf(m.pv, 0)));
        rfq.settle(m, t, tr);
    }

    function test_taker_pays_relayer() public {
        RfqAdapter.Leg memory m = makerLeg();
        RfqAdapter.Leg memory t = legOf(tr.makerNote, tr, idle(address(token)), 1e18, relayer);
        vm.prank(relayer);
        rfq.settle(m, t, tr);
        assertEq(token.balanceOf(relayer), 1e18);
        assertEq(token.balanceOf(address(rfq)), 0);
        assertEq(pool.totalShares(idle(address(token))), 19e18);
    }

    function test_fee_rule() public {
        RfqAdapter.Leg memory m = makerLeg();
        RfqAdapter.Leg memory t = takerLeg();
        RfqAdapter.Leg memory bad = legOf(tr.takerNote, tr, idle(address(tokenB)), 1, relayer);
        vm.expectRevert(RfqAdapter.MakerLegPublic.selector);
        rfq.settle(bad, t, tr);
        // publicOut must equal the fee (nothing left for the adapter).
        bad = legOf(tr.makerNote, tr, idle(address(token)), 2e18, relayer);
        bad.fee = 1e18;
        vm.expectRevert(RfqAdapter.FeeRule.selector);
        rfq.settle(m, bad, tr);
        // A fee needs a relayer (0 would pay the adapter).
        bad = legOf(tr.makerNote, tr, idle(address(token)), 1e18, address(0));
        vm.expectRevert(RfqAdapter.FeeRule.selector);
        rfq.settle(m, bad, tr);
        // A fee comes from an idle position (Aave shares are not token units).
        bad = legOf(tr.makerNote, tr, idOf(address(token), 1), 1e18, relayer);
        vm.expectRevert(RfqAdapter.FeeRule.selector);
        rfq.settle(m, bad, tr);
    }

    /// A plain transfer that spends `nf`.
    function _spendNullifier(bytes32 nf) internal {
        TransactPV.Statement memory s = stmt(0, 0);
        s.nullifiers[0] = nf;
        TransactPV.Ctx memory c = ctxOf(address(0), address(0), 0);
        send(pvOf(s, c), c);
    }
}
