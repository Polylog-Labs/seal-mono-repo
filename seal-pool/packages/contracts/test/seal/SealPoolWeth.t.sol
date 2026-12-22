// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { SealPoolBase } from "./SealPoolBase.sol";
import { RevertingReceiver } from "./mocks/Receivers.sol";
import { SealPool, IWETH } from "../../src/contracts/seal/pool/SealPool.sol";
import { IAaveV3 } from "../../src/contracts/seal/pool/IAaveV3.sol";

/// ETH in Aave mode: wrapped to WETH on deposit, unwrapped on payout.
contract SealPoolWethTest is SealPoolBase {
    uint256 internal constant ETH_AAVE = 1 << 160;

    function _depositEthAave(address from, uint256 amount) internal returns (uint256 shares) {
        vm.prank(from);
        (, shares) =
            pool.deposit{ value: amount }(address(0), amount, digest(nonce++), 1, bytes32(0));
    }

    function test_deposit_wraps_and_supplies() public {
        assertEq(pool.positionId(address(0), 1), ETH_AAVE);
        uint256 shares = _depositEthAave(alice, 1 ether);
        assertEq(shares, 1 ether * 1e6);
        assertEq(pool.totalShares(ETH_AAVE), shares);
        assertEq(address(pool).balance, 0);
        assertEq(weth.balanceOf(address(pool)), 0);
        assertEq(aWeth.balanceOf(address(pool)), 1 ether);
        assertEq(pool.aTokenOf(address(weth)), address(aWeth));
        assertEq(pool.previewRedeem(ETH_AAVE, shares), 1 ether);
    }

    function test_withdraw_unwraps_with_yield() public {
        uint256 shares = _depositEthAave(alice, 1 ether);
        // +10% index; the mock Aave pool gets the WETH (backed by ETH) it now owes.
        aave.setLiquidityIndex(address(weth), RAY * 11 / 10);
        vm.deal(address(weth), address(weth).balance + 0.1 ether);
        weth.mint(address(aave), 0.1 ether);
        uint256 out = pool.previewRedeem(ETH_AAVE, shares);
        assertApproxEqAbs(out, 1.1 ether, 1);
        withdraw(ETH_AAVE, shares, recipient, relayer, 0.01 ether);
        assertEq(recipient.balance, out - 0.01 ether);
        assertEq(relayer.balance, 0.01 ether);
        assertEq(pool.totalShares(ETH_AAVE), 0);
        assertEq(address(pool).balance, 0);
    }

    function test_unwrapped_credit_and_claim_preserve_idle_eth() public {
        RevertingReceiver holder = new RevertingReceiver();
        depositEth(alice, 2 ether);
        uint256 shares = _depositEthAave(alice, 1 ether);
        withdraw(ETH_AAVE, shares, address(holder), relayer, 0.1 ether);
        assertEq(pool.totalShares(ETH_AAVE), 0);
        assertEq(aWeth.balanceOf(address(pool)), 0);
        assertEq(weth.balanceOf(address(pool)), 0);
        assertEq(relayer.balance, 0.1 ether);
        assertEq(pool.pending(address(holder)), 0.9 ether);
        assertEq(address(pool).balance, 2.9 ether);
        holder.setOpen(true);
        holder.claimFrom(pool);
        assertEq(address(holder).balance, 0.9 ether);
        assertEq(pool.pending(address(holder)), 0);
        assertEq(address(pool).balance, 2 ether);
        assertEq(pool.totalShares(0), 2 ether);
    }

    function test_eth_aave_deposits_are_uncapped_and_separate_from_idle() public {
        vm.deal(alice, 30 ether);
        depositEth(alice, 10 ether);
        uint256 shares = _depositEthAave(alice, 12 ether);
        assertEq(address(pool).balance, 10 ether);
        assertEq(pool.totalShares(0), 10 ether);
        assertEq(aWeth.balanceOf(address(pool)), 12 ether);
        assertEq(pool.totalShares(ETH_AAVE), shares);
        assertEq(pool.previewRedeem(ETH_AAVE, shares), 12 ether);
    }

    function test_weth_has_no_aave_position() public {
        list(pool, address(weth), 0);
        weth.mint(alice, 1 ether);
        vm.startPrank(alice);
        weth.approve(address(pool), 1 ether);
        vm.expectRevert(SealPool.BadMode.selector);
        pool.deposit(address(weth), 1 ether, digest(1), 1, bytes32(0));
        // Idle WETH is an ordinary token.
        pool.deposit(address(weth), 1 ether, digest(1), 0, bytes32(0));
        vm.stopPrank();
    }

    function test_disabled_without_weth() public {
        SealPool targetPool = new SealPool(
            verifier,
            hasher,
            IAaveV3(address(aave)),
            IWETH(address(0)),
            NO_BATCH,
            NO_CONSOLIDATE,
            manager
        );
        vm.prank(alice);
        vm.expectRevert(SealPool.BadMode.selector);
        targetPool.deposit{ value: 1 ether }(address(0), 1 ether, digest(1), 1, bytes32(0));
    }

    function test_rejects_stray_eth() public {
        vm.prank(alice);
        (bool success,) = address(pool).call{ value: 1 ether }("");
        assertFalse(success);
    }
}
