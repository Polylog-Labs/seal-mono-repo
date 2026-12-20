// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { AdapterBase } from "./AdapterBase.sol";
import { SealPool, IWETH } from "../../src/contracts/seal/pool/SealPool.sol";
import { IAaveV3, IAaveAToken } from "../../src/contracts/seal/pool/IAaveV3.sol";
import { IntentAdapter, Intent } from "../../src/contracts/seal/adapters/IntentAdapter.sol";
import { IntentFill } from "../../src/contracts/seal/routing/IIntentSolver.sol";
import { MockERC20 } from "./mocks/MockERC20.sol";
import { MockDex, CallbackSolver } from "./mocks/Solvers.sol";

/// The pool manager (SPEC §4.9): add-only position listing on SealPool, and the IntentAdapter
/// fill fee (cap, increase delay, accounting in ERC-20, ETH and crossing fills, claims).
contract PoolManagerTest is AdapterBase {
    uint256 internal sellB;
    uint256 internal buyA;

    function setUp() public override {
        super.setUp();
        sellB = idle(address(tokenB));
        buyA = idle(address(token));
        depositB(alice, 100e18);
    }

    // --- Listing ---

    function test_constructor_rejects_zero_manager() public {
        vm.expectRevert(SealPool.ZeroManager.selector);
        new SealPool(
            verifier,
            hasher,
            IAaveV3(address(aave)),
            IWETH(address(weth)),
            NO_BATCH,
            NO_CONSOLIDATE,
            address(0)
        );
    }

    function test_register_position() public {
        MockERC20 c = new MockERC20();
        uint256 id = idOf(address(c), 0);
        assertFalse(pool.registered(id));
        vm.expectEmit(address(pool));
        emit SealPool.PositionRegistered(id, address(c), 0);
        vm.prank(manager);
        assertEq(pool.registerPosition(address(c), 0), id);
        assertTrue(pool.registered(id));
        assertTrue(pool.registered(idOf(address(0), 0)), "setUp listed ETH idle");
        assertTrue(pool.registered(idOf(address(token), 1)), "setUp listed tokenA Aave");
        assertEq(pool.POOL_MANAGER(), manager);
    }

    function test_register_only_manager() public {
        MockERC20 c = new MockERC20();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(SealPool.NotPoolManager.selector, alice));
        pool.registerPosition(address(c), 0);
    }

    function test_register_rejects() public {
        vm.startPrank(manager);
        vm.expectRevert(SealPool.AlreadyRegistered.selector);
        pool.registerPosition(address(token), 0);
        vm.expectRevert(SealPool.BadToken.selector);
        pool.registerPosition(makeAddr("eoa"), 0);
        vm.expectRevert(SealPool.BadToken.selector);
        pool.registerPosition(address(pool), 0);
        // An aToken of the pool's Aave market, idle, would share an Aave position's balance.
        vm.expectRevert(SealPool.BadToken.selector);
        pool.registerPosition(address(aToken), 0);
        vm.expectRevert(SealPool.BadMode.selector);
        pool.registerPosition(address(tokenB), 2);
        vm.expectRevert(SealPool.BadMode.selector);
        pool.registerPosition(address(weth), 1);
        // tokenB has no Aave reserve: the Aave listing checks it.
        vm.expectRevert(SealPool.NoAaveReserve.selector);
        pool.registerPosition(address(tokenB), 1);
        vm.stopPrank();
    }

    function test_register_checks_the_whole_pool_response() public {
        address candidate = address(new MockERC20());
        bytes memory probe = abi.encodeCall(IAaveAToken.POOL, ());
        bytes memory response = abi.encode(address(aave));

        vm.mockCall(candidate, probe, response);
        vm.expectRevert(SealPool.BadToken.selector);
        list(pool, candidate, 0);

        // The first word still names the pool, but the full response is not one ABI address.
        vm.mockCall(candidate, probe, bytes.concat(response, new bytes(8192)));
        vm.prank(manager);
        // Leave room for registration, but never for copying the oversized response.
        vm.expectSafeMemoryCall(0x80, 0x400);
        pool.registerPosition(candidate, 0);
        assertTrue(pool.registered(idOf(candidate, 0)));
    }

    function test_register_ignores_short_and_failed_pool_probes() public {
        bytes memory probe = abi.encodeCall(IAaveAToken.POOL, ());
        address shortReply = address(new MockERC20());
        vm.mockCall(shortReply, probe, new bytes(31));
        list(pool, shortReply, 0);

        address failed = address(new MockERC20());
        vm.mockCallRevert(failed, probe, abi.encode(address(aave)));
        list(pool, failed, 0);
        assertTrue(pool.registered(idOf(shortReply, 0)));
        assertTrue(pool.registered(idOf(failed, 0)));
    }

    function test_register_preserves_abi_address_validation() public {
        address candidate = address(new MockERC20());
        bytes memory probe = abi.encodeCall(IAaveAToken.POOL, ());
        vm.mockCall(candidate, probe, abi.encode(type(uint256).max));
        vm.expectRevert();
        list(pool, candidate, 0);

        vm.mockCall(candidate, probe, abi.encode(address(this)));
        list(pool, candidate, 0);
        assertTrue(pool.registered(idOf(candidate, 0)));
    }

    function test_deposit_into_unlisted_position_rejected() public {
        MockERC20 c = new MockERC20();
        c.mint(alice, 1e18);
        vm.startPrank(alice);
        c.approve(address(pool), 1e18);
        vm.expectRevert(SealPool.PositionNotRegistered.selector);
        pool.deposit(address(c), 1e18, digest(nonce++), 0, bytes32(0));
        // WETH idle was never listed either.
        vm.expectRevert(SealPool.PositionNotRegistered.selector);
        pool.deposit(address(weth), 1e18, digest(nonce++), 0, bytes32(0));
        vm.stopPrank();
        list(pool, address(c), 0);
        vm.prank(alice);
        (, uint256 shares) = pool.deposit(address(c), 1e18, digest(nonce++), 0, bytes32(0));
        assertEq(shares, 1e18);
    }

    function test_intent_buying_unlisted_position_rejected() public {
        MockERC20 c = new MockERC20();
        Intent memory order = intentOf(terms(sellB, 10e18, idle(address(c)), 20e18, 20e18));
        vm.expectRevert(IntentAdapter.BadBuyPosition.selector);
        intents.validate(order);
        c.mint(solver, 20e18);
        vm.prank(solver);
        c.approve(address(intents), 20e18);
        vm.prank(solver);
        vm.expectRevert(SealPool.PositionNotRegistered.selector);
        intents.fill(one(order), "");
    }

    /// Add-only: no function unlists or disables a position, and the manager has no other
    /// entry point on the pool (no pause, upgrade, sweep or fee setter).
    function test_no_removal_path() public {
        string[8] memory sigs = [
            "unregisterPosition(address,uint256)",
            "removePosition(address,uint256)",
            "delistPosition(address,uint256)",
            "disablePosition(address,uint256)",
            "setRegistered(uint256,bool)",
            "pause()",
            "sweep(address,address,uint256)",
            "setFee(uint16)"
        ];
        vm.startPrank(manager);
        for (uint256 k = 0; k < sigs.length; ++k) {
            (bool success,) =
                address(pool).call(abi.encodeWithSignature(sigs[k], address(token), uint256(0)));
            assertFalse(success, sigs[k]);
        }
        vm.stopPrank();
        assertTrue(pool.registered(buyA));
    }

    // --- Fee policy ---

    function _feeOn(uint16 bps) internal {
        vm.prank(manager);
        intents.setFee(bps);
        skip(intents.FEE_INCREASE_DELAY());
        intents.activateFee();
        assertEq(intents.feeBps(), bps);
    }

    function test_fee_starts_at_zero_manager_from_pool() public view {
        assertEq(intents.feeBps(), 0);
        assertEq(intents.POOL_MANAGER(), manager);
        assertEq(intents.MAX_FEE_BPS(), 25);
        assertEq(intents.FEE_INCREASE_DELAY(), 14 days);
    }

    function test_set_fee_only_manager() public {
        vm.prank(alice);
        vm.expectRevert(IntentAdapter.Unauthorized.selector);
        intents.setFee(1);
    }

    function test_fee_cap() public {
        vm.startPrank(manager);
        vm.expectRevert(abi.encodeWithSelector(IntentAdapter.FeeAboveMaximum.selector, 26));
        intents.setFee(26);
        intents.setFee(25);
        vm.stopPrank();
        assertEq(intents.pendingFeeBps(), 25);
    }

    function test_increase_waits_the_delay() public {
        uint256 availableAt = vm.getBlockTimestamp() + 14 days;
        vm.expectEmit(address(intents));
        emit IntentAdapter.FeeScheduled(10, availableAt);
        vm.prank(manager);
        intents.setFee(10);
        assertEq(intents.feeBps(), 0, "not yet");
        assertEq(intents.feeAvailableAt(), availableAt);
        vm.expectRevert(abi.encodeWithSelector(IntentAdapter.FeeNotReady.selector, availableAt));
        intents.activateFee();
        vm.warp(availableAt - 1);
        vm.expectRevert(abi.encodeWithSelector(IntentAdapter.FeeNotReady.selector, availableAt));
        intents.activateFee();
        vm.warp(availableAt);
        vm.expectEmit(address(intents));
        emit IntentAdapter.FeeChanged(10);
        vm.prank(bob); // anyone
        intents.activateFee();
        assertEq(intents.feeBps(), 10);
        assertEq(intents.feeAvailableAt(), 0);
        vm.expectRevert(IntentAdapter.NoPendingFee.selector);
        intents.activateFee();
    }

    function test_new_increase_restarts_the_delay() public {
        vm.prank(manager);
        intents.setFee(10);
        skip(10 days);
        vm.prank(manager);
        intents.setFee(20);
        assertEq(intents.feeAvailableAt(), vm.getBlockTimestamp() + 14 days);
        skip(13 days);
        vm.expectRevert();
        intents.activateFee();
    }

    function test_decrease_is_immediate_and_cancels_a_pending_increase() public {
        _feeOn(20);
        vm.prank(manager);
        intents.setFee(25);
        vm.expectEmit(address(intents));
        emit IntentAdapter.FeeChanged(5);
        vm.prank(manager);
        intents.setFee(5);
        assertEq(intents.feeBps(), 5);
        assertEq(intents.feeAvailableAt(), 0, "pending increase cancelled");
        vm.expectRevert(IntentAdapter.NoPendingFee.selector);
        intents.activateFee();
    }

    function test_owed_rounds_down() public {
        _feeOn(25);
        (uint256 pays, uint256 fee) = intents.owed(399);
        assertEq(fee, 0);
        assertEq(pays, 399);
        (pays, fee) = intents.owed(400);
        assertEq(fee, 1);
        assertEq(pays, 401);
        (pays, fee) = intents.owed(20e18);
        assertEq(fee, 0.05e18);
        assertEq(pays, 20.05e18);
    }

    function test_fee_accounting_erc20_fill() public {
        _feeOn(25);
        Intent memory order = intentOf(terms(sellB, 10e18, buyA, 20e18, 20e18));
        (, uint256 credit, uint256 pays) = intents.validate(order);
        assertEq(credit, 20e18);
        assertEq(pays, 20.05e18);
        token.mint(solver, 20.05e18);
        bytes32 commitment = pool.noteCommitment(buyA, 20e18, order.terms.receivePrecommitment);
        vm.expectEmit(address(intents));
        emit IntentAdapter.IntentFilled(
            intents.intentHash(order.terms), solver, sellB, buyA, 10e18, 20e18, 0.05e18, 20e18, commitment
        );
        vm.prank(solver);
        IntentFill[] memory fills = intents.fill(one(order), "");
        assertEq(fills[0].buyAmount, 20.05e18);
        assertEq(fills[0].credit, 20e18);
        assertEq(token.balanceOf(solver), 0, "solver paid credit + fee");
        assertEq(pool.totalShares(buyA), 20e18, "owner's note holds exactly the credit");
        assertEq(token.balanceOf(address(pool)), 20e18);
        assertEq(intents.accruedFees(address(token)), 0.05e18);
        assertEq(token.balanceOf(address(intents)), 0.05e18);
        assertEq(token.allowance(address(intents), address(pool)), 0);
    }

    function test_fee_with_callback_solver() public {
        _feeOn(25);
        MockDex dex = new MockDex(21, 10); // 1 B = 2.1 A
        token.mint(address(dex), 1e30);
        CallbackSolver cs = new CallbackSolver(intents, dex);
        cs.run(one(intentOf(terms(sellB, 10e18, buyA, 20e18, 20e18))));
        assertEq(token.balanceOf(address(cs)), 0.95e18, "spread less the fee");
        assertEq(pool.totalShares(buyA), 20e18);
        assertEq(intents.accruedFees(address(token)), 0.05e18);
    }

    function test_fee_accounting_eth_buy() public {
        _feeOn(25);
        vm.deal(solver, 10 ether);
        Intent memory order = intentOf(terms(sellB, 10e18, 0, 2 ether, 2 ether));
        vm.prank(solver);
        intents.fill{ value: 3 ether }(one(order), "");
        assertEq(solver.balance, 10 ether - 2.005 ether, "excess refunded, fee kept");
        assertEq(address(pool).balance, 2 ether);
        assertEq(pool.totalShares(0), 2 ether);
        assertEq(intents.accruedFees(address(0)), 0.005 ether);
        assertEq(address(intents).balance, 0.005 ether);

        // Accrued ETH fees never pay for a later fill, and are never refunded to its solver.
        order = intentOf(terms(sellB, 10e18, 0, 2 ether, 2 ether));
        vm.prank(solver);
        vm.expectRevert(
            abi.encodeWithSelector(IntentAdapter.Underpaid.selector, 2.004 ether, 2.005 ether)
        );
        intents.fill{ value: 2.004 ether }(one(order), "");
        vm.prank(solver);
        intents.fill{ value: 2.5 ether }(one(order), "");
        assertEq(solver.balance, 10 ether - 4.01 ether);
        assertEq(intents.accruedFees(address(0)), 0.01 ether);
        assertEq(address(intents).balance, 0.01 ether);
    }

    /// Alice sells 10 B for 20 A; Bob sells 21 A for 10 B; fee 25 bps. Each side's fee comes
    /// out of what the solver supplies: 20.05 A from Bob's 21 A, 10.025 B from Alice's 10 B plus
    /// 0.025 B of its own.
    function test_fee_accounting_crossing_fills() public {
        _feeOn(25);
        depositToken(bob, 21e18, 0);
        Intent memory firstOrder = intentOf(terms(sellB, 10e18, buyA, 20e18, 20e18));
        Intent memory secondOrder = intentOf(terms(buyA, 21e18, sellB, 10e18, 10e18));
        tokenB.mint(solver, 0.025e18);
        vm.prank(solver);
        intents.fill(two(firstOrder, secondOrder), "");
        assertEq(token.balanceOf(solver), 0.95e18);
        assertEq(tokenB.balanceOf(solver), 0);
        assertEq(pool.totalShares(buyA), 20e18);
        assertEq(pool.totalShares(sellB), 100e18 - 10e18 + 10e18);
        assertEq(intents.accruedFees(address(token)), 0.05e18);
        assertEq(intents.accruedFees(address(tokenB)), 0.025e18);
        assertEq(token.balanceOf(address(intents)), 0.05e18);
        assertEq(tokenB.balanceOf(address(intents)), 0.025e18);
    }

    /// An intent signed while the fee was 0 fills after an increase (the solver pays the fee on
    /// top), and one signed at 25 bps fills after a decrease, each crediting the same amount.
    function test_open_intent_fillable_after_fee_change() public {
        vm.prank(manager);
        intents.setFee(25);
        skip(14 days - 50);
        Intent memory order = intentOf(terms(sellB, 10e18, buyA, 20e18, 20e18));
        skip(50);
        intents.activateFee();
        token.mint(solver, 20.05e18);
        vm.prank(solver);
        intents.fill(one(order), "");
        assertEq(pool.totalShares(buyA), 20e18);

        Intent memory j = intentOf(terms(sellB, 10e18, buyA, 20e18, 20e18));
        vm.prank(manager);
        intents.setFee(0);
        token.mint(solver, 20e18);
        vm.prank(solver);
        intents.fill(one(j), "");
        assertEq(pool.totalShares(buyA), 40e18);
        assertEq(token.balanceOf(solver), 0);
        assertEq(intents.accruedFees(address(token)), 0.05e18);
    }

    function test_claim_fees_pays_only_the_manager() public {
        _feeOn(25);
        Intent memory order = intentOf(terms(sellB, 10e18, buyA, 20e18, 20e18));
        Intent memory j = intentOf(terms(sellB, 10e18, 0, 2 ether, 2 ether));
        token.mint(solver, 20.05e18);
        vm.prank(solver);
        intents.fill(one(order), "");
        vm.deal(solver, 3 ether);
        vm.prank(solver);
        intents.fill{ value: 2.005 ether }(one(j), "");

        vm.expectEmit(address(intents));
        emit IntentAdapter.FeesClaimed(address(token), 0.05e18);
        vm.prank(bob); // anyone may trigger it
        assertEq(intents.claimFees(address(token)), 0.05e18);
        assertEq(token.balanceOf(manager), 0.05e18);
        assertEq(token.balanceOf(address(intents)), 0);
        assertEq(intents.accruedFees(address(token)), 0);

        uint256 bobEth = bob.balance;
        vm.prank(bob);
        intents.claimFees(address(0));
        assertEq(manager.balance, 0.005 ether);
        assertEq(bob.balance, bobEth);
        assertEq(address(intents).balance, 0);

        // Nothing accrued: pays 0.
        assertEq(intents.claimFees(address(token)), 0);
        assertEq(token.balanceOf(manager), 0.05e18);
    }
}
