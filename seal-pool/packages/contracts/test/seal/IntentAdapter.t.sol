// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { AdapterBase } from "./AdapterBase.sol";
import { SealPool } from "../../src/contracts/seal/pool/SealPool.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";
import { IntentAdapter, IntentTerms, Intent } from "../../src/contracts/seal/adapters/IntentAdapter.sol";
import { IntentFill } from "../../src/contracts/seal/routing/IIntentSolver.sol";
import { MockDex, CallbackSolver } from "./mocks/Solvers.sol";

contract IntentAdapterTest is AdapterBase {
    uint256 internal sellB;
    uint256 internal buyA;

    function setUp() public override {
        super.setUp();
        sellB = idle(address(tokenB));
        buyA = idle(address(token));
        depositB(alice, 10e18);
    }

    /// Alice sells 10 B for at least 20 A (idle).
    function limit() internal returns (Intent memory) {
        return intentOf(terms(sellB, 10e18, buyA, 20e18, 20e18));
    }

    function test_limit_fill() public {
        Intent memory order = limit();
        token.mint(solver, 20e18);
        bytes32 commitment = pool.noteCommitment(buyA, 20e18, order.terms.receivePrecommitment);
        vm.expectEmit(address(intents));
        emit IntentAdapter.IntentFilled(
            intents.intentHash(order.terms), solver, sellB, buyA, 10e18, 20e18, 0, 20e18, commitment
        );
        vm.prank(solver);
        IntentFill[] memory fills = intents.fill(one(order), "");
        assertEq(fills[0].sellAmount, 10e18);
        assertEq(fills[0].buyAmount, 20e18);
        assertEq(tokenB.balanceOf(solver), 10e18);
        assertEq(token.balanceOf(solver), 0);
        assertEq(token.balanceOf(address(pool)), 20e18);
        assertEq(pool.totalShares(buyA), 20e18);
        assertEq(pool.totalShares(sellB), 0);
        assertEq(token.balanceOf(address(intents)), 0);
        assertEq(token.allowance(address(intents), address(pool)), 0);
        assertTrue(pool.nullifierSpent(nullifierAt(order.pv, 0)));
        // nf0, nf1, then the owner's three outputs, then the bought note.
        assertEq(pool.nextIndex(), 5);
    }

    function test_dutch_decay() public {
        IntentTerms memory orderTerms = terms(sellB, 10e18, buyA, 30e18, 20e18);
        assertEq(intents.amountAt(orderTerms, orderTerms.auctionStart), 30e18);
        assertEq(intents.amountAt(orderTerms, orderTerms.auctionStart + 25), 27.5e18);
        assertEq(intents.amountAt(orderTerms, orderTerms.auctionEnd), 20e18);
        assertEq(intents.amountAt(orderTerms, orderTerms.expiresAt), 20e18);
        Intent memory order = intentOf(orderTerms);
        vm.warp(orderTerms.auctionStart + 50);
        (, uint256 credit, uint256 pays) = intents.validate(order);
        assertEq(credit, 25e18);
        assertEq(pays, 25e18);
        token.mint(solver, 25e18);
        vm.prank(solver);
        intents.fill(one(order), "");
        assertEq(pool.totalShares(buyA), 25e18);
        assertEq(token.balanceOf(solver), 0);
    }

    function test_expired() public {
        Intent memory order = limit();
        token.mint(solver, 20e18);
        vm.warp(order.terms.expiresAt + 1);
        vm.prank(solver);
        vm.expectRevert(
            abi.encodeWithSelector(
                IntentAdapter.IntentExpired.selector, intents.intentHash(order.terms)
            )
        );
        intents.fill(one(order), "");
    }

    function test_second_fill_rejected_by_nullifiers() public {
        Intent memory order = limit();
        token.mint(solver, 40e18);
        vm.prank(solver);
        intents.fill(one(order), "");
        vm.prank(solver);
        vm.expectRevert(SealPool.AlreadySpent.selector);
        intents.fill(one(order), "");
        vm.expectRevert(IntentAdapter.NullifierSpent.selector);
        intents.validate(order);
    }

    function test_cancel_by_spending_an_input() public {
        Intent memory order = limit();
        // The owner spends the intent's input note in a plain transfer: same nullifier.
        TransactPV.Statement memory statement = newStatement(0, 0);
        statement.nullifiers[0] = nullifierAt(order.pv, 0);
        TransactPV.Ctx memory context = spendContext(address(0), address(0), 0);
        send(encodeStatement(statement, context), context);
        token.mint(solver, 20e18);
        vm.prank(solver);
        vm.expectRevert(SealPool.AlreadySpent.selector);
        intents.fill(one(order), "");
    }

    function test_underpaying_solver_reverts_all() public {
        Intent memory order = limit();
        token.mint(solver, 20e18);
        vm.prank(solver);
        token.approve(address(intents), 20e18 - 1);
        vm.prank(solver);
        vm.expectRevert(IntentAdapter.TokenCallFailed.selector);
        intents.fill(one(order), "");
        assertFalse(pool.nullifierSpent(nullifierAt(order.pv, 0)));
        assertEq(tokenB.balanceOf(solver), 0);
    }

    function test_tampered_terms_break_the_proof() public {
        Intent memory order = limit();
        order.terms.endAmount = 1;
        order.terms.startAmount = 1;
        token.mint(solver, 20e18);
        vm.prank(solver);
        vm.expectRevert(SealPool.ContextMismatch.selector);
        intents.fill(one(order), "");
        vm.expectRevert(IntentAdapter.ContextMismatch.selector);
        intents.validate(order);
    }

    function test_sell_slot_must_match_terms() public {
        IntentTerms memory orderTerms = terms(sellB, 10e18, buyA, 20e18, 20e18);
        Intent memory order = intentOf(orderTerms);
        order.terms.sellShares = 9e18;
        vm.expectRevert(IntentAdapter.SellMismatch.selector);
        intents.validate(order);
        vm.prank(solver);
        vm.expectRevert(IntentAdapter.SellMismatch.selector);
        intents.fill(one(order), "");
    }

    function test_terms_shape() public {
        _rejects(terms(sellB, 10e18, buyA, 10e18, 20e18), IntentAdapter.RisingAuction.selector);
        _rejects(terms(sellB, 10e18, buyA, 20e18, 0), IntentAdapter.ZeroFloor.selector);
        _rejects(terms(sellB, 10e18, sellB, 20e18, 20e18), IntentAdapter.SamePosition.selector);
        IntentTerms memory orderTerms = terms(sellB, 10e18, buyA, 20e18, 20e18);
        orderTerms.auctionEnd = orderTerms.expiresAt + 1;
        _rejects(orderTerms, IntentAdapter.AuctionOutlastsIntent.selector);
        orderTerms = terms(sellB, 10e18, buyA, 20e18, 20e18);
        orderTerms.auctionStart = orderTerms.auctionEnd + 1;
        _rejects(orderTerms, IntentAdapter.AuctionEndsBeforeStart.selector);
        orderTerms = terms(sellB, 10e18, buyA, 20e18, 20e18);
        orderTerms.receivePrecommitment = 0;
        _rejects(orderTerms, IntentAdapter.ZeroPrecommitment.selector);
        _rejects(
            terms(sellB, 10e18, idOf(address(token), 2), 20e18, 20e18), SealPool.BadMode.selector
        );
        _rejects(terms(sellB, 10e18, buyA | (1 << 200), 20e18, 20e18), SealPool.BadMode.selector);
        vm.expectRevert(IntentAdapter.EmptyFill.selector);
        intents.fill(new Intent[](0), "");
    }

    function _rejects(IntentTerms memory orderTerms, bytes4 sel) internal {
        Intent memory order = intentOf(orderTerms);
        vm.expectRevert(sel);
        intents.validate(order);
    }

    /// Alice sells 10 B for 20 A; Bob sells 21 A for 10 B. A solver with no tokens fills both
    /// and keeps 1 A.
    function test_crossing_intents() public {
        depositToken(bob, 21e18, 0);
        Intent memory firstOrder = intentOf(terms(sellB, 10e18, buyA, 20e18, 20e18));
        Intent memory secondOrder = intentOf(terms(buyA, 21e18, sellB, 10e18, 10e18));
        vm.prank(solver);
        intents.fill(two(firstOrder, secondOrder), "");
        assertEq(token.balanceOf(solver), 1e18);
        assertEq(tokenB.balanceOf(solver), 0);
        // Alice's 20 A and Bob's 10 B are back in the pool as new notes.
        assertEq(pool.totalShares(buyA), 20e18);
        assertEq(pool.totalShares(sellB), 10e18);
        assertEq(token.balanceOf(address(pool)), 20e18);
        assertEq(tokenB.balanceOf(address(pool)), 10e18);
    }

    function test_callback_solver_without_capital() public {
        MockDex dex = new MockDex(21, 10); // 1 B = 2.1 A
        token.mint(address(dex), 1e30);
        CallbackSolver cs = new CallbackSolver(intents, dex);
        Intent memory order = limit();
        cs.run(one(order));
        assertEq(token.balanceOf(address(cs)), 1e18, "solver keeps the spread");
        assertEq(tokenB.balanceOf(address(cs)), 0);
        assertEq(pool.totalShares(buyA), 20e18);
    }

    function test_buy_into_aave() public {
        uint256 buyAave = idOf(address(token), 1);
        Intent memory order = intentOf(terms(sellB, 10e18, buyAave, 20e18, 20e18));
        token.mint(solver, 20e18);
        vm.prank(solver);
        intents.fill(one(order), "");
        assertEq(pool.totalShares(buyAave), 20e18 * 1e6);
        assertEq(aToken.balanceOf(address(pool)), 20e18);
        assertEq(pool.previewRedeem(buyAave, 20e18 * 1e6), 20e18);
    }

    function test_buy_eth_with_value_and_refund() public {
        Intent memory order = intentOf(terms(sellB, 10e18, 0, 2 ether, 2 ether));
        vm.deal(solver, 3 ether);
        vm.prank(solver);
        intents.fill{ value: 3 ether }(one(order), "");
        assertEq(solver.balance, 1 ether, "excess refunded");
        assertEq(address(pool).balance, 2 ether);
        assertEq(pool.totalShares(0), 2 ether);
        assertEq(address(intents).balance, 0);
    }

    function test_buy_eth_underpaid() public {
        Intent memory order = intentOf(terms(sellB, 10e18, 0, 2 ether, 2 ether));
        vm.deal(solver, 3 ether);
        vm.prank(solver);
        vm.expectRevert(abi.encodeWithSelector(IntentAdapter.Underpaid.selector, 1 ether, 2 ether));
        intents.fill{ value: 1 ether }(one(order), "");
    }

    function test_sell_eth_from_aave() public {
        uint256 ethAave = idOf(address(0), 1);
        vm.prank(bob);
        (, uint256 shares) =
            pool.deposit{ value: 1 ether }(address(0), 1 ether, digest(nonce++), 1, bytes32(0));
        assertEq(shares, 1e24);
        Intent memory order = intentOf(terms(ethAave, 1e24, sellB, 5e18, 5e18));
        tokenB.mint(solver, 5e18);
        uint256 before = solver.balance;
        vm.prank(solver);
        intents.fill(one(order), "");
        assertEq(solver.balance - before, 1 ether);
        assertEq(pool.totalShares(sellB), 15e18);
    }
}
