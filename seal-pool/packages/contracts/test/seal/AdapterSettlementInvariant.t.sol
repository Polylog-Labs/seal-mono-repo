// SPDX-License-Identifier: MIT
// Ports the settlement properties of seal-pool-mono-internal@f5e718ad
// seal-pool/packages/contracts/test/invariant/{AdapterBalances,IntentSolvency}.t.sol.
pragma solidity ^0.8.28;

import { AdapterBase } from "./AdapterBase.sol";
import { Intent } from "../../src/contracts/seal/adapters/IntentAdapter.sol";
import { RfqAdapter } from "../../src/contracts/seal/adapters/RfqAdapter.sol";
import { SealRouteSolver, RouteCall } from "../../src/contracts/seal/routing/SealRouteSolver.sol";
import { MockSwapRouter, ISwapRouter02 } from "./mocks/MockUniswapV3.sol";

contract IntentSolvencyInvariantTest is AdapterBase {
    uint256 internal positionA;
    uint256 internal positionB;
    uint256 internal notesA;
    uint256 internal notesB;
    uint256 internal outstandingFees;
    uint256 internal paidFees;
    uint16 internal constant FEE_BPS = 10;

    function setUp() public override {
        super.setUp();
        positionA = idle(address(token));
        positionB = idle(address(tokenB));
        vm.prank(manager);
        intents.setFee(FEE_BPS);
        vm.warp(intents.feeAvailableAt());
        intents.activateFee();
        actDeposit(1 ether);
        bytes4[] memory actions = new bytes4[](4);
        actions[0] = this.actDeposit.selector;
        actions[1] = this.actFill.selector;
        actions[2] = this.actWithdraw.selector;
        actions[3] = this.actClaimFees.selector;
        targetContract(address(this));
        targetSelector(FuzzSelector({ addr: address(this), selectors: actions }));
    }

    function actDeposit(uint256 seed) public {
        uint256 amount = bound(seed, 1e6, 1 ether);
        depositB(alice, amount);
        notesB += amount;
    }

    function actFill(uint256 seed) external {
        if (notesB == 0) return;
        // The largest reserve balance in this handler is bounded by the call count times 1 ETH.
        // forge-lint: disable-next-line(unsafe-typecast)
        uint128 sell = uint128(bound(seed, 1, notesB));
        uint128 credit = sell * 2;
        uint256 fee = uint256(credit) * FEE_BPS / 10_000;
        Intent memory order = intentOf(terms(positionB, sell, positionA, credit, credit));
        token.mint(solver, credit + fee);
        vm.prank(solver);
        intents.fill(one(order), "");
        assertTrue(pool.nullifierSpent(nullifierAt(order.pv, 0)));
        notesB -= sell;
        notesA += credit;
        outstandingFees += fee;
    }

    function actWithdraw(uint256 seed) external {
        if (notesA == 0) return;
        uint256 amount = bound(seed, 1, notesA);
        uint256 before = token.balanceOf(recipient);
        withdraw(positionA, amount, recipient, relayer, 0);
        assertEq(token.balanceOf(recipient) - before, amount);
        notesA -= amount;
    }

    function actClaimFees() external {
        assertEq(intents.claimFees(address(token)), outstandingFees);
        paidFees += outstandingFees;
        outstandingFees = 0;
    }

    function invariant_private_shares_and_adapter_fees_are_backed() public view {
        assertEq(pool.totalShares(positionA), notesA);
        assertEq(pool.totalShares(positionB), notesB);
        assertEq(token.balanceOf(address(pool)), notesA);
        assertEq(tokenB.balanceOf(address(pool)), notesB);
        assertEq(token.balanceOf(address(intents)), outstandingFees);
        assertEq(intents.accruedFees(address(token)), outstandingFees);
        assertEq(token.balanceOf(manager), paidFees);
        assertEq(tokenB.balanceOf(address(intents)), 0);
        assertEq(token.allowance(address(intents), address(pool)), 0);
    }
}

contract AdapterBalancesInvariantTest is AdapterBase {
    SealRouteSolver internal routeSolver;
    MockSwapRouter internal router;
    uint256 internal positionA;
    uint256 internal positionB;
    uint256 internal notesA;
    uint256 internal notesB;

    function setUp() public override {
        super.setUp();
        routeSolver = new SealRouteSolver(intents);
        router = new MockSwapRouter();
        router.setRate(address(tokenB), address(token), 2, 1);
        token.mint(address(router), 1e24);
        positionA = idle(address(token));
        positionB = idle(address(tokenB));
        actRouteFill(1 ether);
        bytes4[] memory actions = new bytes4[](2);
        actions[0] = this.actRouteFill.selector;
        actions[1] = this.actRfq.selector;
        targetContract(address(this));
        targetSelector(FuzzSelector({ addr: address(this), selectors: actions }));
    }

    function actRouteFill(uint256 seed) public {
        // forge-lint: disable-next-line(unsafe-typecast)
        uint128 sell = uint128(bound(seed, 1, 1 ether));
        depositB(alice, sell);
        uint128 credit = sell * 2 - 1;
        Intent memory order = intentOf(terms(positionB, sell, positionA, credit, credit));
        ISwapRouter02.ExactInputSingleParams memory swap = ISwapRouter02.ExactInputSingleParams(
            address(tokenB), address(token), 500, address(routeSolver), sell, credit, 0
        );
        RouteCall[] memory route = new RouteCall[](1);
        route[0] = RouteCall({
            target: address(router),
            data: abi.encodeCall(ISwapRouter02.exactInputSingle, (swap)),
            token: address(tokenB),
            allowance: sell,
            value: 0
        });
        uint256 before = token.balanceOf(solver);
        vm.prank(solver);
        routeSolver.fill(one(order), route);
        assertEq(token.balanceOf(solver) - before, 1);
        notesA += credit;
    }

    function actRfq() external {
        depositB(alice, 10e18);
        depositToken(bob, 20e18, 0);
        RfqAdapter.Terms memory terms_ = tradeTerms();
        RfqAdapter.Leg memory maker = legOf(terms_.takerNote, terms_, 0, 0, address(0));
        RfqAdapter.Leg memory taker = legOf(terms_.makerNote, terms_, 0, 0, address(0));
        rfq.settle(maker, taker, terms_);
        notesA += 20e18;
        notesB += 10e18;
    }

    function invariant_adapters_release_inventory_and_allowances() public view {
        assertEq(pool.totalShares(positionA), notesA);
        assertEq(pool.totalShares(positionB), notesB);
        assertEq(token.balanceOf(address(pool)), notesA);
        assertEq(tokenB.balanceOf(address(pool)), notesB);
        assertEq(address(routeSolver).balance + address(intents).balance + address(rfq).balance, 0);
        assertEq(token.balanceOf(address(routeSolver)) + tokenB.balanceOf(address(routeSolver)), 0);
        assertEq(token.balanceOf(address(intents)) + tokenB.balanceOf(address(intents)), 0);
        assertEq(token.balanceOf(address(rfq)) + tokenB.balanceOf(address(rfq)), 0);
        assertEq(tokenB.allowance(address(routeSolver), address(router)), 0);
        assertEq(token.allowance(address(routeSolver), address(intents)), 0);
        assertEq(token.allowance(address(intents), address(pool)), 0);
    }
}
