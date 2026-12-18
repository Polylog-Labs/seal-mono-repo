// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { console } from "forge-std/Test.sol";
import { AdapterBase } from "./AdapterBase.sol";
import { IntentAdapter, Intent } from "../../src/contracts/seal/adapters/IntentAdapter.sol";
import { IntentFill } from "../../src/contracts/seal/routing/IIntentSolver.sol";
import { SealRouteSolver, RouteCall } from "../../src/contracts/seal/routing/SealRouteSolver.sol";
import { MockSwapRouter, ISwapRouter02 } from "./mocks/MockUniswapV3.sol";
import { MockERC20, MockWETH } from "./mocks/MockERC20.sol";

/// The route solver against the real intent adapter and pool (mock verifier) and a fixed-rate
/// SwapRouter02 stand-in: per-step exact allowances and their reset, multi-fill allowance
/// accumulation, ETH on both sides through WETH, exact conservation of every token, the refused
/// selectors and every failure reverting the whole fill.
contract SealRouteSolverTest is AdapterBase {
    SealRouteSolver internal rs;
    MockSwapRouter internal router;
    address internal constant FILLER = address(0xF111);
    uint256 internal a;
    uint256 internal b;
    uint256 internal eth;

    function setUp() public override {
        super.setUp();
        rs = new SealRouteSolver(intents);
        router = new MockSwapRouter();
        // 1 B = 2 A; 1 ETH = 3 B.
        router.setRate(address(tokenB), address(token), 2, 1);
        router.setRate(address(token), address(tokenB), 1, 2);
        router.setRate(address(weth), address(tokenB), 3, 1);
        router.setRate(address(tokenB), address(weth), 1, 3);
        token.mint(address(router), 1e24);
        tokenB.mint(address(router), 1e24);
        vm.deal(address(this), 50 ether);
        weth.deposit{ value: 50 ether }();
        assertTrue(weth.transfer(address(router), 50 ether));
        a = idle(address(token));
        b = idle(address(tokenB));
        eth = idOf(address(0), 0);
        depositB(alice, 100e18);
        depositToken(alice, 100e18, 0);
        depositEth(alice, 5 ether);
    }

    function swap(address inputToken, address tOut, uint256 amountIn)
        internal
        view
        returns (RouteCall memory)
    {
        ISwapRouter02.ExactInputSingleParams memory params =
            ISwapRouter02.ExactInputSingleParams(inputToken, tOut, 500, address(rs), amountIn, 0, 0);
        return RouteCall({
            target: address(router),
            data: abi.encodeCall(ISwapRouter02.exactInputSingle, (params)),
            token: inputToken,
            allowance: amountIn,
            value: 0
        });
    }

    function route1(RouteCall memory s) internal pure returns (RouteCall[] memory route) {
        route = new RouteCall[](1);
        route[0] = s;
    }

    function fixed_(uint256 sell, uint128 shares, uint256 buy, uint128 amount)
        internal
        returns (Intent memory)
    {
        return intentOf(terms(sell, shares, buy, amount, amount));
    }

    /// Everything the test tracks, per token (A, B).
    function held(address who) internal view returns (uint256[2] memory h) {
        h[0] = token.balanceOf(who);
        h[1] = tokenB.balanceOf(who);
    }

    function test_multi_fill_shares_one_allowance_and_conserves() public {
        Intent[] memory list = new Intent[](3);
        // Two sell B for A, one sells A for B.
        list[0] = fixed_(b, 10e18, a, 19e18);
        list[1] = fixed_(b, 5e18, a, 9e18);
        list[2] = fixed_(a, 4e18, b, 1.9e18);
        // Keep the 1.9 B the third intent is owed; swap the other 13.1 B for 26.2 A, which with
        // the 4 A sold covers the 28 A owed.
        RouteCall[] memory route = route1(swap(address(tokenB), address(token), 13.1e18));
        uint256[2] memory poolBefore = held(address(pool));
        uint256[2] memory routerBefore = held(address(router));
        vm.prank(FILLER);
        IntentFill[] memory fills = rs.fill(list, route);
        assertEq(fills.length, 3);
        assertEq(fills[0].sellAmount, 10e18);
        assertEq(fills[2].buyAmount, 1.9e18);
        // The filler keeps the margin: 26.2 + 4 - 28 = 2.2 A, and no B.
        assertEq(token.balanceOf(FILLER), 2.2e18);
        assertEq(tokenB.balanceOf(FILLER), 0);
        // Conservation: pool, router and filler account for every unit.
        uint256[2] memory poolNow = held(address(pool));
        uint256[2] memory routerNow = held(address(router));
        assertEq(poolNow[0] + routerNow[0] + 2.2e18, poolBefore[0] + routerBefore[0]);
        assertEq(poolNow[1] + routerNow[1], poolBefore[1] + routerBefore[1]);
        assertEq(router.allowanceSeen(), 13.1e18);
        // Nothing stays on the solver or the adapter, no allowance stays anywhere.
        assertEq(held(address(rs))[0] + held(address(rs))[1], 0);
        assertEq(held(address(intents))[0] + held(address(intents))[1], 0);
        assertEq(token.allowance(address(rs), address(intents)), 0);
        assertEq(tokenB.allowance(address(rs), address(router)), 0);
        assertEq(pool.totalShares(a), 100e18 - 4e18 + 28e18);
        assertEq(pool.totalShares(b), 100e18 - 15e18 + 1.9e18);
    }

    function test_unused_sold_tokens_and_allowances_do_not_stay() public {
        Intent memory order = fixed_(b, 10e18, a, 16e18);
        RouteCall[] memory route = new RouteCall[](2);
        // A no-selector call granted (and not using) an allowance, then a partial swap.
        route[0] = RouteCall({
            target: address(router), data: "", token: address(tokenB), allowance: 1, value: 0
        });
        route[1] = swap(address(tokenB), address(token), 9e18);
        vm.prank(FILLER);
        rs.fill(one(order), route);
        assertEq(router.calls(), 2);
        assertEq(tokenB.balanceOf(FILLER), 1e18);
        assertEq(token.balanceOf(FILLER), 2e18);
        assertEq(tokenB.allowance(address(rs), address(router)), 0);
        assertEq(held(address(rs))[0] + held(address(rs))[1], 0);
    }

    /// Sell ETH: the route wraps it and swaps WETH for B. Buy ETH: the route swaps B for WETH,
    /// unwraps, and the solver sends the ETH owed to the adapter.
    function test_eth_both_sides() public {
        Intent memory sellEth = fixed_(eth, 2 ether, b, 5.9e18);
        RouteCall[] memory route = new RouteCall[](2);
        route[0] = RouteCall({
            target: address(weth),
            data: abi.encodeCall(MockWETH.deposit, ()),
            token: address(0),
            allowance: 0,
            value: 2 ether
        });
        route[1] = swap(address(weth), address(tokenB), 2 ether);
        vm.prank(FILLER);
        rs.fill(one(sellEth), route);
        assertEq(tokenB.balanceOf(FILLER), 0.1e18);
        assertEq(pool.totalShares(eth), 3 ether);

        Intent memory buyEth = fixed_(b, 9e18, eth, 2.9 ether);
        route[0] = swap(address(tokenB), address(weth), 9e18);
        route[1] = RouteCall({
            target: address(weth),
            data: abi.encodeCall(MockWETH.withdraw, (3 ether)),
            token: address(0),
            allowance: 0,
            value: 0
        });
        uint256 before = FILLER.balance;
        vm.prank(FILLER);
        rs.fill(one(buyEth), route);
        assertEq(FILLER.balance - before, 0.1 ether);
        assertEq(pool.totalShares(eth), 5.9 ether);
        assertEq(address(rs).balance, 0);
        assertEq(address(intents).balance, 0);
    }

    function routeFailed(uint256 step, bytes memory reason) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(SealRouteSolver.RouteFailed.selector, step, reason);
    }

    /// An underfunded route, a router that pulls past its allowance, re-enters the solver or
    /// drives its callback, a refused selector after a good swap, and a token without an
    /// allowance: each reverts the whole fill and moves nothing.
    function test_every_route_failure_reverts_whole_fill() public {
        Intent[] memory list = new Intent[](2);
        list[0] = fixed_(b, 10e18, a, 19e18);
        list[1] = fixed_(b, 10e18, a, 19e18);
        for (uint256 m = 0; m < 6; ++m) {
            RouteCall[] memory route = route1(swap(address(tokenB), address(token), 20e18));
            bytes memory reason;
            if (m == 0) {
                // 24 A covers the first buyer only: the adapter's second pull fails.
                route[0] = swap(address(tokenB), address(token), 12e18);
                reason = abi.encodeWithSelector(IntentAdapter.TokenCallFailed.selector);
            } else if (m == 1) {
                router.setMode(MockSwapRouter.Mode.PULL_MORE);
                reason = routeFailed(0, abi.encodeWithSignature("Panic(uint256)", 0x11));
            } else if (m == 2) {
                router.setMode(MockSwapRouter.Mode.REENTER_FILL);
                reason = routeFailed(0, abi.encodeWithSelector(SealRouteSolver.Reentrancy.selector));
            } else if (m == 3) {
                router.setMode(MockSwapRouter.Mode.CALL_CALLBACK);
                reason =
                    routeFailed(0, abi.encodeWithSelector(SealRouteSolver.Unauthorized.selector));
            } else if (m == 4) {
                route = new RouteCall[](2);
                route[0] = swap(address(tokenB), address(token), 20e18);
                route[1] = RouteCall({
                    target: address(token),
                    data: abi.encodeCall(MockERC20.approve, (FILLER, type(uint256).max)),
                    token: address(0),
                    allowance: 0,
                    value: 0
                });
                reason = abi.encodeWithSelector(
                    SealRouteSolver.RefusedSelector.selector, 1, MockERC20.approve.selector
                );
            } else {
                route[0].token = address(0);
                reason = abi.encodeWithSelector(SealRouteSolver.InvalidAllowance.selector, 0);
            }
            uint256[2] memory poolBefore = held(address(pool));
            uint256 leaves = pool.nextIndex();
            vm.prank(FILLER);
            vm.expectRevert(reason);
            rs.fill(list, route);
            router.setMode(MockSwapRouter.Mode.HONEST);
            assertEq(held(address(pool))[0], poolBefore[0]);
            assertEq(held(address(pool))[1], poolBefore[1]);
            assertEq(pool.nextIndex(), leaves);
            assertFalse(pool.nullifierSpent(nullifierAt(list[0].pv, 0)));
        }
        RouteCall[] memory good = route1(swap(address(tokenB), address(token), 20e18));
        vm.prank(FILLER);
        rs.fill(list, good);
        assertTrue(pool.nullifierSpent(nullifierAt(list[1].pv, 0)));
        assertEq(token.balanceOf(FILLER), 2e18);
    }

    function test_refused_selectors() public view {
        bytes4[18] memory refused = [
            bytes4(0x23b872dd),
            0x095ea7b3,
            bytes4(keccak256("increaseAllowance(address,uint256)")),
            0xd505accf, // ERC-2612 permit
            0x8fcbaf0c, // DAI permit
            bytes4(keccak256("transferFromAndCall(address,address,uint256)")),
            bytes4(keccak256("transferFromAndCall(address,address,uint256,bytes)")),
            bytes4(keccak256("approveAndCall(address,uint256)")),
            bytes4(keccak256("approveAndCall(address,uint256,bytes)")),
            0x87517c45, // Permit2 approve
            0x2b67b570, // Permit2 permit (single)
            0x2a2d80d1, // Permit2 permit (batch)
            0x36c78516, // Permit2 transferFrom
            0x0d58b1db, // Permit2 transferFrom (batch)
            0x30f28b7a, // permitTransferFrom
            0xedd9444b, // permitTransferFrom (batch)
            0x137c29fe, // permitWitnessTransferFrom
            0xfe8ec1a7 // permitWitnessTransferFrom (batch)
        ];
        for (uint256 i = 0; i < refused.length; ++i) {
            assertTrue(rs.refuses(refused[i]));
        }
        assertFalse(rs.refuses(ISwapRouter02.exactInputSingle.selector));
        assertFalse(rs.refuses(0xa9059cbb)); // transfer: moves only the solver's own tokens
        assertFalse(rs.refuses(MockWETH.deposit.selector));
        assertFalse(rs.refuses(MockWETH.withdraw.selector));
    }

    function test_only_adapter_during_own_fill_calls_back() public {
        vm.expectRevert(SealRouteSolver.Unauthorized.selector);
        rs.intentCallback(new IntentFill[](0), abi.encode(new RouteCall[](0)));
        vm.prank(address(intents));
        vm.expectRevert(SealRouteSolver.Unauthorized.selector);
        rs.intentCallback(new IntentFill[](0), abi.encode(new RouteCall[](0)));
    }

    /// The custody assumption, pinned: tokens left on the solver go to whoever fills next.
    function test_tokens_left_on_solver_go_to_next_filler() public {
        token.mint(address(rs), 123);
        Intent[] memory list = one(fixed_(b, 10e18, a, 20e18));
        RouteCall[] memory route = route1(swap(address(tokenB), address(token), 10e18));
        vm.prank(FILLER);
        rs.fill(list, route);
        assertEq(token.balanceOf(FILLER), 123);
        assertEq(token.balanceOf(address(rs)), 0);
    }

    function test_constructor_needs_code() public {
        vm.expectRevert(SealRouteSolver.NoCode.selector);
        new SealRouteSolver(IntentAdapter(payable(address(0xdead))));
    }

    /// Gas of `fill` through the solver, mock verifier: one intent with one swap, and two crossing
    /// intents with one net swap. Mean of 8 warm runs (leaf inserts vary with the tree).
    function test_gas_route_solver() public {
        for (uint256 i = 0; i < 4; ++i) {
            depositB(bob, 1000e18);
            depositToken(bob, 1000e18, 0);
        }
        uint256[2] memory sum;
        for (uint256 r = 0; r < 8; ++r) {
            Intent memory firstOrder = fixed_(b, 10e18, a, 19e18);
            RouteCall[] memory route = route1(swap(address(tokenB), address(token), 10e18));
            vm.prank(FILLER);
            uint256 gasBefore = gasleft();
            rs.fill(one(firstOrder), route);
            sum[0] += gasBefore - gasleft();
            Intent memory secondOrder = fixed_(b, 10e18, a, 19e18);
            Intent memory thirdOrder = fixed_(a, 4e18, b, 1.9e18);
            route = route1(swap(address(tokenB), address(token), 8.1e18));
            vm.prank(FILLER);
            gasBefore = gasleft();
            rs.fill(two(secondOrder, thirdOrder), route);
            sum[1] += gasBefore - gasleft();
        }
        console.log("route solver: one intent, one swap      ", sum[0] / 8);
        console.log("route solver: two crossing, one net swap", sum[1] / 8);
    }
}
