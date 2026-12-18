// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { AdapterBase } from "./AdapterBase.sol";
import { Intent } from "../../src/contracts/seal/adapters/IntentAdapter.sol";
import { SealRouteSolver, RouteCall } from "../../src/contracts/seal/routing/SealRouteSolver.sol";
import { MockERC20 } from "./mocks/MockERC20.sol";

contract SealRouteSelectorTest is AdapterBase {
    SealRouteSolver internal rs;

    function setUp() public override {
        super.setUp();
        rs = new SealRouteSolver(intents);
        depositB(alice, 10e18);
    }

    function test_multicall_route_reverts_before_dispatch() public {
        Intent memory order = intentOf(
            terms(idle(address(tokenB)), 10e18, idle(address(token)), 19e18, 19e18)
        );
        bytes4 multicall = bytes4(keccak256("multicall(bytes[])"));
        bytes[] memory calls = new bytes[](1);
        calls[0] = abi.encodeWithSignature("balanceOf(address)", address(rs));
        RouteCall[] memory route = new RouteCall[](1);
        route[0] = RouteCall({
            target: address(token),
            data: abi.encodeWithSelector(multicall, calls),
            token: address(0),
            allowance: 0,
            value: 0
        });

        uint256 leaves = pool.nextIndex();
        vm.prank(solver);
        vm.expectRevert(
            abi.encodeWithSelector(SealRouteSolver.RefusedSelector.selector, 0, multicall)
        );
        rs.fill(one(order), route);

        route[0].data = abi.encodeCall(MockERC20.transferFrom, (solver, address(rs), 0));
        vm.prank(solver);
        vm.expectRevert(
            abi.encodeWithSelector(
                SealRouteSolver.RefusedSelector.selector, 0, MockERC20.transferFrom.selector
            )
        );
        rs.fill(one(order), route);
        assertEq(pool.nextIndex(), leaves);
        assertFalse(pool.nullifierSpent(nullifierAt(order.pv, 0)));
    }

    function test_common_multicall_wrappers_are_refused() public view {
        assertTrue(rs.refuses(bytes4(keccak256("multicall(bytes[])"))));
        assertTrue(rs.refuses(bytes4(keccak256("multicall(uint256,bytes[])"))));
        assertTrue(rs.refuses(bytes4(keccak256("aggregate((address,bytes)[])"))));
        assertTrue(rs.refuses(bytes4(keccak256("tryAggregate(bool,(address,bytes)[])"))));
        assertTrue(rs.refuses(bytes4(keccak256("blockAndAggregate((address,bytes)[])"))));
        assertTrue(rs.refuses(bytes4(keccak256("tryBlockAndAggregate(bool,(address,bytes)[])"))));
        assertTrue(rs.refuses(bytes4(keccak256("aggregate3((address,bool,bytes)[])"))));
        assertTrue(rs.refuses(bytes4(keccak256("aggregate3Value((address,bool,uint256,bytes)[])"))));
    }
}
