// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { SealPoolBase } from "./SealPoolBase.sol";
import { SealPool } from "../../src/contracts/seal/pool/SealPool.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";

/// `transactForAction`: the caller is the recipient bound in ctx, and `actionHash` ≠ 0.
contract SealPoolActionTest is SealPoolBase {
    address internal adapter = makeAddr("adapter");
    address internal thief = makeAddr("thief");

    function _actionCtx(address to, uint256 fee) internal view returns (TransactPV.Ctx memory c) {
        c = ctxOf(to, fee == 0 ? address(0) : relayer, fee);
        c.actionHash = keccak256("action");
    }

    function _run(address caller, uint256[76] memory pv, TransactPV.Ctx memory c) internal {
        vm.prank(caller);
        pool.transactForAction(
            hex"", pv, c.relayer, c.fee, c.actionHash, c.memoHash, c.hint, c.expiry
        );
    }

    function test_pays_the_adapter() public {
        depositEth(alice, 1 ether);
        TransactPV.Ctx memory c = _actionCtx(adapter, 0.1 ether);
        TransactPV.Statement memory s = stmt(0, 1 ether);
        _run(adapter, pvOf(s, c), c);
        assertEq(adapter.balance, 0.9 ether);
        assertEq(relayer.balance, 0.1 ether);
        assertTrue(pool.nullifierSpent(s.nullifiers[0]));
        assertEq(pool.nextIndex(), 4);
    }

    function test_zero_public_out_moves_nothing() public {
        depositToken(alice, 1e18, 0);
        TransactPV.Ctx memory c = _actionCtx(adapter, 0);
        _run(adapter, pvOf(stmt(0, 0), c), c);
        assertEq(pool.nextIndex(), 4);
        assertEq(token.balanceOf(address(pool)), 1e18);
    }

    function test_wrong_recipient() public {
        depositEth(alice, 1 ether);
        TransactPV.Ctx memory c = _actionCtx(adapter, 0);
        uint256[76] memory pv = pvOf(stmt(0, 1 ether), c);
        // Anyone else running the adapter's proof is the recipient in its own ctx: mismatch.
        vm.expectRevert(SealPool.ContextMismatch.selector);
        _run(thief, pv, c);
        // Nor does the plain path take it.
        vm.expectRevert(SealPool.ActionUnsupported.selector);
        send(pv, c);
        _run(adapter, pv, c);
        assertEq(adapter.balance, 1 ether);
    }

    function test_requires_action_hash() public {
        depositEth(alice, 1 ether);
        TransactPV.Ctx memory c = ctxOf(adapter, address(0), 0);
        uint256[76] memory pv = pvOf(stmt(0, 1 ether), c);
        vm.expectRevert(SealPool.ActionRequired.selector);
        _run(adapter, pv, c);
    }

    function test_checks_as_transact() public {
        depositEth(alice, 1 ether);
        TransactPV.Ctx memory c = _actionCtx(adapter, 0);
        TransactPV.Statement memory s = stmt(0, 0.5 ether);
        uint256[76] memory pv = pvOf(s, c);
        _run(adapter, pv, c);
        vm.expectRevert(SealPool.AlreadySpent.selector);
        _run(adapter, pv, c);
        vm.warp(c.expiry + 1);
        pv = pvOf(stmt(0, 0.5 ether), c);
        vm.expectRevert(SealPool.Expired.selector);
        _run(adapter, pv, c);
    }
}
