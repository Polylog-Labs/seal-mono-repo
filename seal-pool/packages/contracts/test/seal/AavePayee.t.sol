// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { SealPoolBase } from "./SealPoolBase.sol";
import { IAaveV3 } from "../../src/contracts/seal/pool/IAaveV3.sol";
import { SealPool } from "../../src/contracts/seal/pool/SealPool.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";

/// Reserve routing and accounting. The base supplies a mock verifier. SealPoolReal
/// exercises an Aave redemption with a proof and the deployed verifier code.
contract AavePayeeTest is SealPoolBase {
    uint256 internal id;
    uint256 internal shares;

    function setUp() public override {
        super.setUp();
        id = idOf(address(token), 1);
        depositToken(alice, 17, 0);
        shares = depositToken(alice, 100, 1);
    }

    function test_recipient_and_relayer_receive_exactly_their_legs_once() public {
        TransactPV.Statement memory statement = newStatement(id, shares);
        TransactPV.Ctx memory context = spendContext(recipient, relayer, 7);
        uint256[76] memory values = encodeStatement(statement, context);
        vm.expectCall(address(aave), abi.encodeCall(IAaveV3.withdraw, (address(token), 93, recipient)), 1);
        vm.expectCall(address(aave), abi.encodeCall(IAaveV3.withdraw, (address(token), 7, relayer)), 1);
        send(values, context);
        vm.expectRevert(SealPool.AlreadySpent.selector);
        send(values, context);
        assertEq(token.balanceOf(recipient), 93);
        assertEq(token.balanceOf(relayer), 7);
        assertEq(token.balanceOf(address(pool)), 17);
        assertEq(pool.totalShares(id), 0);
        assertEq(aToken.balanceOf(address(pool)), 0);
    }

    function test_same_payee_and_fee_only_take_one_withdrawal_each() public {
        aave.setLiquidityIndex(address(token), 1.5e27);
        token.mint(address(aave), 50);
        uint256 first = pool.previewRedeem(id, shares / 2);
        assertEq(pool.previewPayout(id, shares / 2, recipient, recipient, 1), first);
        vm.expectCall(address(aave), abi.encodeCall(IAaveV3.withdraw, (address(token), first, recipient)), 1);
        withdraw(id, shares / 2, recipient, recipient, 1);
        uint256 second = pool.previewRedeem(id, shares / 2);
        vm.expectCall(address(aave), abi.encodeCall(IAaveV3.withdraw, (address(token), second, relayer)), 1);
        withdraw(id, shares / 2, address(0), relayer, second);
        assertEq(token.balanceOf(recipient), first);
        assertEq(token.balanceOf(relayer), second);
        assertEq(token.balanceOf(address(pool)), 17);
    }

    function test_positive_legs_cannot_pay_the_pool_or_the_aToken() public {
        // Even when only the fee destination is invalid, the first withdrawal must not start.
        vm.expectCall(address(aave), abi.encodeWithSelector(IAaveV3.withdraw.selector), 0);
        for (uint256 i; i < 4; ++i) {
            address invalid = i % 2 == 0 ? address(pool) : address(aToken);
            TransactPV.Ctx memory context = spendContext(i < 2 ? invalid : recipient, i < 2 ? relayer : invalid, 1);
            TransactPV.Statement memory statement = newStatement(id, shares);
            uint256[76] memory values = encodeStatement(statement, context);
            vm.expectRevert(SealPool.InvalidAavePayee.selector);
            send(values, context);
            assertFalse(pool.nullifierSpent(statement.nullifiers[0]));
            assertFalse(pool.nullifierSpent(statement.nullifiers[1]));
            assertEq(pool.totalShares(id), shares);
            assertEq(token.balanceOf(recipient), 0);
            assertEq(token.balanceOf(address(pool)), 17);
            assertEq(aToken.balanceOf(address(pool)), 100);
        }
    }

    function test_direct_fee_receipt_is_checked_and_failure_keeps_the_note() public {
        TransactPV.Ctx memory context = spendContext(recipient, relayer, 5);
        TransactPV.Statement memory statement = newStatement(id, shares);
        uint256[76] memory values = encodeStatement(statement, context);
        uint256 leaves = pool.nextIndex();
        // The reserve returns the right amount but has credited nothing.
        vm.mockCall(address(aave), abi.encodeCall(IAaveV3.withdraw, (address(token), 5, relayer)), abi.encode(5));
        vm.expectRevert(SealPool.InexactTransfer.selector);
        send(values, context);
        assertEq(token.balanceOf(recipient), 0);
        assertEq(token.balanceOf(relayer), 0);
        assertEq(pool.nextIndex(), leaves);
        assertEq(pool.totalShares(id), shares);
        assertEq(aToken.balanceOf(address(pool)), 100);
        assertFalse(pool.nullifierSpent(statement.nullifiers[0]));
        assertFalse(pool.nullifierSpent(statement.nullifiers[1]));
        vm.clearMockedCalls();
        send(values, context);
        assertEq(token.balanceOf(recipient), 95);
        assertEq(token.balanceOf(relayer), 5);
    }

    function test_one_scaled_unit_cannot_pay_two_positive_legs() public {
        aave.setLiquidityIndex(address(token), 2e27);
        token.mint(address(aave), 100);
        uint256 burn = 1_100_000;
        assertEq(pool.previewRedeem(id, burn), 2);
        TransactPV.Ctx memory context = spendContext(recipient, relayer, 1);
        TransactPV.Statement memory statement = newStatement(id, burn);
        uint256[76] memory values = encodeStatement(statement, context);
        vm.expectRevert(SealPool.AaveRedeemsZero.selector);
        pool.previewPayout(id, burn, recipient, relayer, 1);
        vm.expectRevert(SealPool.AaveRedeemsZero.selector);
        send(values, context);
        assertFalse(pool.nullifierSpent(statement.nullifiers[0]));
        assertEq(pool.totalShares(id), shares);
        withdraw(id, burn, recipient, address(0), 0);
        assertEq(token.balanceOf(recipient), 2);
    }

    function test_split_does_not_spend_an_extra_scaled_unit() public {
        aave.setLiquidityIndex(address(token), 1.5e27);
        token.mint(address(aave), 50);
        uint256 burn = 2_100_000;
        assertEq(pool.previewRedeem(id, burn), 3);
        // Paying 2 and 1 separately would take three scaled units. The quote permits two.
        assertEq(pool.previewPayout(id, burn, recipient, relayer, 1), 2);
        withdraw(id, burn, recipient, relayer, 1);
        assertEq(aToken.scaledBalanceOf(address(pool)), 98);
        assertEq(token.balanceOf(recipient), 1);
        assertEq(token.balanceOf(relayer), 1);
        assertEq(token.balanceOf(address(pool)), 17);
    }

    function test_batch_rollback_boundary_is_internal_to_settlement() public {
        SealPool.BatchSlot memory slot;
        slot.recipient = recipient;
        vm.expectRevert(SealPool.OnlySelf.selector);
        pool.redeemBatchAave(id, shares, slot);
        assertEq(pool.totalShares(id), shares);
        assertEq(aToken.balanceOf(address(pool)), 100);
    }
}
