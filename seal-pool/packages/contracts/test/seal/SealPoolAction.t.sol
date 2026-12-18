// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { SealPoolBase } from "./SealPoolBase.sol";
import { SealPool } from "../../src/contracts/seal/pool/SealPool.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";

/// `transactForAction`: the caller is the recipient bound in ctx, and `actionHash` ≠ 0.
contract SealPoolActionTest is SealPoolBase {
    address internal adapter = makeAddr("adapter");
    address internal thief = makeAddr("thief");

    function _actionCtx(address to, uint256 fee) internal view returns (TransactPV.Ctx memory context) {
        context = spendContext(to, fee == 0 ? address(0) : relayer, fee);
        context.actionHash = keccak256("action");
    }

    function _run(address caller, uint256[76] memory values, TransactPV.Ctx memory context) internal {
        vm.prank(caller);
        pool.transactForAction(
            hex"",
            values,
            context.relayer,
            context.fee,
            context.actionHash,
            context.memoHash,
            context.hint,
            context.expiry
        );
    }

    function test_pays_the_adapter() public {
        depositEth(alice, 1 ether);
        TransactPV.Ctx memory context = _actionCtx(adapter, 0.1 ether);
        TransactPV.Statement memory statement = newStatement(0, 1 ether);
        _run(adapter, encodeStatement(statement, context), context);
        assertEq(adapter.balance, 0.9 ether);
        assertEq(relayer.balance, 0.1 ether);
        assertTrue(pool.nullifierSpent(statement.nullifiers[0]));
        assertEq(pool.nextIndex(), 4);
    }

    function test_zero_public_out_moves_nothing() public {
        depositToken(alice, 1e18, 0);
        TransactPV.Ctx memory context = _actionCtx(adapter, 0);
        _run(adapter, encodeStatement(newStatement(0, 0), context), context);
        assertEq(pool.nextIndex(), 4);
        assertEq(token.balanceOf(address(pool)), 1e18);
    }

    function test_wrong_recipient() public {
        depositEth(alice, 1 ether);
        TransactPV.Ctx memory context = _actionCtx(adapter, 0);
        uint256[76] memory values = encodeStatement(newStatement(0, 1 ether), context);
        // Anyone else running the adapter's proof is the recipient in its own ctx: mismatch.
        vm.expectRevert(SealPool.ContextMismatch.selector);
        _run(thief, values, context);
        // Nor does the plain path take it.
        vm.expectRevert(SealPool.ActionUnsupported.selector);
        send(values, context);
        _run(adapter, values, context);
        assertEq(adapter.balance, 1 ether);
    }

    function test_requires_action_hash() public {
        depositEth(alice, 1 ether);
        TransactPV.Ctx memory context = spendContext(adapter, address(0), 0);
        uint256[76] memory values = encodeStatement(newStatement(0, 1 ether), context);
        vm.expectRevert(SealPool.ActionRequired.selector);
        _run(adapter, values, context);
    }

    function test_checks_as_transact() public {
        depositEth(alice, 1 ether);
        TransactPV.Ctx memory context = _actionCtx(adapter, 0);
        TransactPV.Statement memory statement = newStatement(0, 0.5 ether);
        uint256[76] memory values = encodeStatement(statement, context);
        _run(adapter, values, context);
        vm.expectRevert(SealPool.AlreadySpent.selector);
        _run(adapter, values, context);
        vm.warp(context.expiry + 1);
        values = encodeStatement(newStatement(0, 0.5 ether), context);
        vm.expectRevert(SealPool.Expired.selector);
        _run(adapter, values, context);
    }
}
