// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { AdapterBase } from "./AdapterBase.sol";
import { CallAdapter } from "../../src/contracts/seal/adapters/CallAdapter.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";
import { MockERC20 } from "./mocks/MockERC20.sol";

contract CallSwapFixture {
    function returnNative() external payable {
        (bool ok,) = msg.sender.call{ value: msg.value }("");
        require(ok);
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
        returns (CallAdapter.Action memory a, bytes memory auth, bytes32 nf)
    {
        a = CallAdapter.Action(
            address(venue),
            150_000,
            idle(address(tokenB)),
            minimum,
            minimum,
            digest(nonce++),
            digest(nonce++),
            abi.encodeCall(venue.swap, (token, tokenB, take, 14_400e6))
        );
        TransactPV.Statement memory s = stmt(idle(address(token)), 10 ether);
        nf = s.nullifiers[0];
        TransactPV.Ctx memory ctx = TransactPV.Ctx(
            adapter.executor(nf),
            relayer,
            FEE,
            adapter.actionHash(a),
            0,
            0,
            block.timestamp + 1 days
        );
        auth = abi.encodeCall(
            pool.transactForAction,
            (hex"", pvOf(s, ctx), relayer, FEE, ctx.actionHash, ctx.memoHash, ctx.hint, ctx.expiry)
        );
    }

    function test_swapCreditsEntireReturnAndPaysRelayer() public {
        (CallAdapter.Action memory a, bytes memory auth, bytes32 nf) =
            order(10 ether - FEE, 14_000e6);
        address executor = adapter.executor(nf);
        tokenB.mint(executor, 321); // pre-existing dust belongs to neither the order nor the venue.
        (, uint256 shares) = adapter.execute(a, auth);
        assertEq(shares, 14_400e6);
        assertEq(tokenB.balanceOf(address(pool)), 14_400e6);
        assertEq(tokenB.balanceOf(executor), 321);
        assertEq(token.allowance(executor, address(venue)), 0);
        assertEq(tokenB.allowance(executor, address(pool)), 0);
        assertEq(token.balanceOf(relayer), FEE);
        assertTrue(pool.nullifierSpent(nf));
        vm.expectRevert();
        adapter.execute(a, auth);
        vm.expectRevert();
        CallAdapter(payable(executor)).run(a, auth, address(token));
    }

    function test_nativeInputAndOutputCreditsOnlyTheReturnedETH() public {
        depositEth(alice, 1 ether);
        uint256 net = 1 ether - FEE;
        CallAdapter.Action memory a = CallAdapter.Action(
            address(venue),
            100_000,
            0,
            net,
            net,
            digest(nonce++),
            0,
            abi.encodeCall(venue.returnNative, ())
        );
        TransactPV.Statement memory s = stmt(0, 1 ether);
        address instance = adapter.executor(s.nullifiers[0]);
        vm.deal(instance, 100);
        TransactPV.Ctx memory ctx = TransactPV.Ctx(
            instance, relayer, FEE, adapter.actionHash(a), 0, 0, block.timestamp + 1 hours
        );
        bytes memory auth = abi.encodeCall(
            pool.transactForAction,
            (hex"", pvOf(s, ctx), relayer, FEE, ctx.actionHash, ctx.memoHash, ctx.hint, ctx.expiry)
        );
        uint256 beforeFee = relayer.balance;
        (, uint256 shares) = adapter.execute(a, auth);
        assertEq(shares, net);
        assertEq(instance.balance, 100);
        assertEq(relayer.balance, beforeFee + FEE);
    }

    function test_shortOutputRollsBackWithdrawalAndFee() public {
        (CallAdapter.Action memory a, bytes memory auth, bytes32 nf) =
            order(10 ether - FEE, 14_401e6);
        vm.expectRevert(CallAdapter.InsufficientOutput.selector);
        adapter.execute(a, auth);
        assertFalse(pool.nullifierSpent(nf));
        assertEq(token.balanceOf(relayer), 0);
        assertEq(adapter.executor(nf).code.length, 0);
    }

    function test_unspentInputRollsBack() public {
        (CallAdapter.Action memory a, bytes memory auth, bytes32 nf) = order(1 ether, 14_000e6);
        vm.expectRevert(CallAdapter.InvalidAction.selector);
        adapter.execute(a, auth);
        assertFalse(pool.nullifierSpent(nf));
    }

    function test_changedCalldataOrDestinationAndTargetRevert() public {
        (CallAdapter.Action memory a, bytes memory auth, bytes32 nf) = order(10 ether, 14_000e6);
        vm.expectRevert(CallAdapter.CallFailed.selector);
        adapter.execute(a, auth);
        a.precommitment = digest(nonce++);
        vm.expectRevert(CallAdapter.InvalidAction.selector);
        adapter.execute(a, auth);
        a.data = hex"1234";
        vm.expectRevert(CallAdapter.InvalidAction.selector);
        adapter.execute(a, auth);
        assertFalse(pool.nullifierSpent(nf));
    }
}
