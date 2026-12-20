// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {Test} from "forge-std/Test.sol";
import {MarginFees} from "../../src/contracts/margin/MarginFees.sol";

contract MarginFeesTest is Test {
    MarginFees private fees;

    function setUp() public {
        fees = new MarginFees(address(this));
        fees.scheduleFees(10, 10);
        skip(fees.DELAY());
        fees.activateFees();
    }

    function test_mixed_change_reports_only_active_rates_until_notice_expires() public {
        uint256 readyAt = vm.getBlockTimestamp() + fees.DELAY();
        vm.expectEmit(address(fees));
        emit MarginFees.FeesActivated(5, 10);
        vm.expectEmit(address(fees));
        emit MarginFees.FeesScheduled(5, 15, readyAt);
        fees.scheduleFees(5, 15);
        assertEq(fees.privateFeeBps(), 5);
        assertEq(fees.publicFeeBps(), 10);

        vm.warp(readyAt - 1);
        vm.expectRevert(abi.encodeWithSelector(MarginFees.FeesNotReady.selector, readyAt));
        fees.activateFees();
        vm.warp(readyAt);
        vm.expectEmit(address(fees));
        emit MarginFees.FeesActivated(5, 15);
        fees.activateFees();
        assertEq(fees.publicFeeBps(), 15);
    }

    function test_decreases_and_unchanged_rates_are_announced_immediately() public {
        vm.expectEmit(address(fees));
        emit MarginFees.FeesActivated(10, 3);
        fees.scheduleFees(10, 3);
        vm.expectEmit(address(fees));
        emit MarginFees.FeesActivated(10, 3);
        fees.scheduleFees(10, 3);
        assertEq(fees.privateFeeBps(), 10);
        assertEq(fees.publicFeeBps(), 3);
        assertEq(fees.readyAt(), 0);
    }
}
