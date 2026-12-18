// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { AdapterBase } from "./AdapterBase.sol";
import { CallAdapter } from "../../src/contracts/seal/adapters/CallAdapter.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";
import { MockERC20 } from "./mocks/MockERC20.sol";

contract CallSwapFixture {
    function returnNative() external payable {
        (bool success,) = msg.sender.call{ value: msg.value }("");
        require(success);
    }

    function swap(MockERC20 input, MockERC20 output, uint256 take, uint256 give) external {
        require(input.transferFrom(msg.sender, address(this), take));
        require(output.transfer(msg.sender, give));
    }
}

contract CallAdapterTest is AdapterBase {
    CallAdapter adapter;
    CallSwapFixture venue;
    uint256 constant FEE = 1e15;

    function setUp() public override {
        super.setUp();
        adapter = new CallAdapter(pool);
        venue = new CallSwapFixture();
        depositToken(alice, 10 ether, 0);
        tokenB.mint(address(venue), 14_400e6);
    }

    function order(uint256 take, uint256 minimum)
        internal
        returns (CallAdapter.Action memory action, bytes memory authorization, bytes32 firstNullifier)
    {
        action = CallAdapter.Action(
            address(venue),
            150_000,
            idle(address(tokenB)),
            minimum,
            minimum,
            digest(nonce++),
            digest(nonce++),
            abi.encodeCall(venue.swap, (token, tokenB, take, 14_400e6))
        );
        TransactPV.Statement memory statement = newStatement(idle(address(token)), 10 ether);
        firstNullifier = statement.nullifiers[0];
        TransactPV.Ctx memory context = TransactPV.Ctx(
            adapter.executor(firstNullifier),
            relayer,
            FEE,
            adapter.actionHash(action),
            0,
            0,
            block.timestamp + 1 days
        );
        authorization = abi.encodeCall(
            pool.transactForAction,
            (
                hex"",
                encodeStatement(statement, context),
                relayer,
                FEE,
                context.actionHash,
                context.memoHash,
                context.hint,
                context.expiry
            )
        );
    }

    function test_swapCreditsEntireReturnAndPaysRelayer() public {
        (CallAdapter.Action memory action, bytes memory authorization, bytes32 firstNullifier) =
            order(10 ether - FEE, 14_000e6);
        address executor = adapter.executor(firstNullifier);
        tokenB.mint(executor, 321); // pre-existing dust belongs to neither the order nor the venue.
        (, uint256 shares) = adapter.execute(action, authorization);
        assertEq(shares, 14_400e6);
        assertEq(tokenB.balanceOf(address(pool)), 14_400e6);
        assertEq(tokenB.balanceOf(executor), 321);
        assertEq(token.allowance(executor, address(venue)), 0);
        assertEq(tokenB.allowance(executor, address(pool)), 0);
        assertEq(token.balanceOf(relayer), FEE);
        assertTrue(pool.nullifierSpent(firstNullifier));
        vm.expectRevert();
        adapter.execute(action, authorization);
        vm.expectRevert();
        CallAdapter(payable(executor)).run(action, authorization, address(token));
    }

    function test_nativeInputAndOutputCreditsOnlyTheReturnedETH() public {
        depositEth(alice, 1 ether);
        uint256 net = 1 ether - FEE;
        CallAdapter.Action memory action = CallAdapter.Action(
            address(venue),
            100_000,
            0,
            net,
            net,
            digest(nonce++),
            0,
            abi.encodeCall(venue.returnNative, ())
        );
        TransactPV.Statement memory statement = newStatement(0, 1 ether);
        address instance = adapter.executor(statement.nullifiers[0]);
        vm.deal(instance, 100);
        TransactPV.Ctx memory context = TransactPV.Ctx(
            instance, relayer, FEE, adapter.actionHash(action), 0, 0, block.timestamp + 1 hours
        );
        bytes memory authorization = abi.encodeCall(
            pool.transactForAction,
            (
                hex"",
                encodeStatement(statement, context),
                relayer,
                FEE,
                context.actionHash,
                context.memoHash,
                context.hint,
                context.expiry
            )
        );
        uint256 beforeFee = relayer.balance;
        (, uint256 shares) = adapter.execute(action, authorization);
        assertEq(shares, net);
        assertEq(instance.balance, 100);
        assertEq(relayer.balance, beforeFee + FEE);
    }

    function test_shortOutputRollsBackWithdrawalAndFee() public {
        (CallAdapter.Action memory action, bytes memory authorization, bytes32 firstNullifier) =
            order(10 ether - FEE, 14_401e6);
        vm.expectRevert(CallAdapter.InsufficientOutput.selector);
        adapter.execute(action, authorization);
        assertFalse(pool.nullifierSpent(firstNullifier));
        assertEq(token.balanceOf(relayer), 0);
        assertEq(adapter.executor(firstNullifier).code.length, 0);
    }

    function test_unspentInputRollsBack() public {
        (CallAdapter.Action memory action, bytes memory authorization, bytes32 firstNullifier) =
            order(1 ether, 14_000e6);
        vm.expectRevert(CallAdapter.InvalidAction.selector);
        adapter.execute(action, authorization);
        assertFalse(pool.nullifierSpent(firstNullifier));
    }

    function test_changedCalldataOrDestinationAndTargetRevert() public {
        (CallAdapter.Action memory action, bytes memory authorization, bytes32 firstNullifier) =
            order(10 ether, 14_000e6);
        vm.expectRevert(CallAdapter.CallFailed.selector);
        adapter.execute(action, authorization);
        action.precommitment = digest(nonce++);
        vm.expectRevert(CallAdapter.InvalidAction.selector);
        adapter.execute(action, authorization);
        action.data = hex"1234";
        vm.expectRevert(CallAdapter.InvalidAction.selector);
        adapter.execute(action, authorization);
        assertFalse(pool.nullifierSpent(firstNullifier));
    }
}
