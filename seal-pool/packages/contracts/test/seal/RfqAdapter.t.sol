// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { AdapterBase } from "./AdapterBase.sol";
import { SealPool } from "../../src/contracts/seal/pool/SealPool.sol";
import { RfqCalldata } from "../../src/contracts/seal/settlement/RfqCalldata.sol";
import { RfqAdapter } from "../../src/contracts/seal/adapters/RfqAdapter.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";

/// @dev The maker pays 10 B to the taker and receives 20 A in the same settlement.
contract RfqAdapterTest is AdapterBase {
    RfqAdapter.Terms internal trade;

    function setUp() public override {
        super.setUp();
        depositB(alice, 10e18);
        depositToken(bob, 20e18, 0);
        trade = tradeTerms();
    }

    function makerLeg() internal returns (RfqAdapter.Leg memory) {
        return legOf(trade.takerNote, trade, 0, 0, address(0));
    }

    function takerLeg() internal returns (RfqAdapter.Leg memory) {
        return legOf(trade.makerNote, trade, 0, 0, address(0));
    }

    function _spent(RfqAdapter.Leg memory tradeLeg) internal view returns (bool) {
        return pool.nullifierSpent(nullifierAt(tradeLeg.pv, 0)) && pool.nullifierSpent(nullifierAt(tradeLeg.pv, 1));
    }

    function test_settle() public {
        RfqAdapter.Leg memory maker = makerLeg();
        RfqAdapter.Leg memory taker = takerLeg();
        uint256 before = pool.nextIndex();
        bytes32 tradeHash = rfq.tradeHash(trade.makerNote, trade.takerNote, trade.deadline, trade.nonce);
        vm.expectEmit(address(rfq));
        emit RfqAdapter.RfqSettled(tradeHash, trade.makerNote, trade.takerNote);
        vm.prank(relayer);
        assertEq(rfq.settle(maker, taker, trade), tradeHash);
        assertTrue(_spent(maker) && _spent(taker));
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
        bytes memory input = abi.encodeCall(rfq.settle, (maker, taker, trade));
        bytes memory prefix = new bytes(400);
        bytes memory tail = new bytes(input.length - prefix.length);
        for (uint256 i; i < prefix.length; ++i) prefix[i] = input[i];
        for (uint256 i; i < tail.length; ++i) tail[i] = input[prefix.length + i];
        address[] memory pages = new address[](1);
        pages[0] = transport.publish(prefix);
        assertFalse(_spent(maker));
        assertFalse(_spent(taker));
        vm.expectEmit(address(rfq));
        emit RfqAdapter.RfqSettled(
            rfq.tradeHash(trade.makerNote, trade.takerNote, trade.deadline, trade.nonce),
            trade.makerNote,
            trade.takerNote
        );
        transport.settle(pages, tail);
        assertTrue(_spent(maker) && _spent(taker));
    }

    function test_mismatched_note() public {
        RfqAdapter.Leg memory taker = takerLeg();
        // The maker's output is not the agreed note for the taker.
        RfqAdapter.Leg memory maker = legOf(digest(999), trade, 0, 0, address(0));
        vm.expectRevert(RfqAdapter.NoteMismatch.selector);
        rfq.settle(maker, taker, trade);
        // Legs swapped (each pays itself): the convention is checked.
        maker = makerLeg();
        vm.expectRevert(RfqAdapter.NoteMismatch.selector);
        rfq.settle(taker, maker, trade);
        RfqAdapter.Terms memory same = trade;
        same.makerNote = same.takerNote;
        vm.expectRevert(RfqAdapter.SameNote.selector);
        rfq.settle(maker, taker, same);
    }

    function test_past_deadline() public {
        RfqAdapter.Leg memory maker = makerLeg();
        RfqAdapter.Leg memory taker = takerLeg();
        vm.warp(trade.deadline + 1);
        vm.expectRevert(RfqAdapter.TradeExpired.selector);
        rfq.settle(maker, taker, trade);
    }

    function test_leg_reused_with_other_trade() public {
        RfqAdapter.Leg memory maker = makerLeg();
        RfqAdapter.Terms memory other = trade;
        other.nonce = bytes32(uint256(0xbeef));
        RfqAdapter.Leg memory taker = legOf(other.makerNote, other, 0, 0, address(0));
        vm.expectRevert(SealPool.ContextMismatch.selector);
        rfq.settle(maker, taker, other);
        // Taker leg bound to another deadline: the maker leg ran first and is rolled back.
        other = trade;
        other.deadline = trade.deadline + 1;
        taker = legOf(trade.makerNote, other, 0, 0, address(0));
        vm.expectRevert(SealPool.ContextMismatch.selector);
        rfq.settle(maker, taker, trade);
        assertFalse(pool.nullifierSpent(nullifierAt(maker.pv, 0)));
    }

    function test_nullifier_already_spent() public {
        RfqAdapter.Leg memory maker = makerLeg();
        RfqAdapter.Leg memory taker = takerLeg();
        // The maker spends an input elsewhere (this is also how a party backs out).
        _spendNullifier(nullifierAt(maker.pv, 1));
        vm.expectRevert(abi.encodeWithSelector(RfqAdapter.AlreadySpent.selector, nullifierAt(maker.pv, 1)));
        rfq.settle(maker, taker, trade);
    }

    function test_nullifier_shared_across_legs() public {
        RfqAdapter.Leg memory maker = makerLeg();
        RfqAdapter.Leg memory taker = takerLeg();
        // Copy the first nullifier into both legs.
        for (uint256 i = 0; i < 8; ++i) {
            taker.pv[8 + i] = maker.pv[8 + i];
        }
        vm.expectRevert(abi.encodeWithSelector(RfqAdapter.AlreadySpent.selector, nullifierAt(maker.pv, 0)));
        rfq.settle(maker, taker, trade);
    }

    function test_taker_pays_relayer() public {
        RfqAdapter.Leg memory maker = makerLeg();
        RfqAdapter.Leg memory taker = legOf(trade.makerNote, trade, idle(address(token)), 1e18, relayer);
        vm.prank(relayer);
        rfq.settle(maker, taker, trade);
        assertEq(token.balanceOf(relayer), 1e18);
        assertEq(token.balanceOf(address(rfq)), 0);
        assertEq(pool.totalShares(idle(address(token))), 19e18);
    }

    function test_fee_rule() public {
        RfqAdapter.Leg memory maker = makerLeg();
        RfqAdapter.Leg memory taker = takerLeg();
        RfqAdapter.Leg memory bad = legOf(trade.takerNote, trade, idle(address(tokenB)), 1, relayer);
        vm.expectRevert(RfqAdapter.MakerLegPublic.selector);
        rfq.settle(bad, taker, trade);
        // publicOut must equal the fee (nothing left for the adapter).
        bad = legOf(trade.makerNote, trade, idle(address(token)), 2e18, relayer);
        bad.fee = 1e18;
        vm.expectRevert(RfqAdapter.FeeRule.selector);
        rfq.settle(maker, bad, trade);
        // A fee needs a relayer (0 would pay the adapter).
        bad = legOf(trade.makerNote, trade, idle(address(token)), 1e18, address(0));
        vm.expectRevert(RfqAdapter.FeeRule.selector);
        rfq.settle(maker, bad, trade);
        // A fee comes from an idle position (Aave shares are not token units).
        bad = legOf(trade.makerNote, trade, idOf(address(token), 1), 1e18, relayer);
        vm.expectRevert(RfqAdapter.FeeRule.selector);
        rfq.settle(maker, bad, trade);
    }

    /// A plain transfer that spends `nf`.
    function _spendNullifier(bytes32 nullifier) internal {
        TransactPV.Statement memory statement = newStatement(0, 0);
        statement.nullifiers[0] = nullifier;
        TransactPV.Ctx memory context = spendContext(address(0), address(0), 0);
        send(encodeStatement(statement, context), context);
    }
}
