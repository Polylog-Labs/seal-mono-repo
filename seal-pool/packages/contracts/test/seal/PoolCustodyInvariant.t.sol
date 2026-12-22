// SPDX-License-Identifier: MIT
// Ports the accounting and custody properties of seal-pool-mono-internal@f5e718ad
// seal-pool/packages/contracts/test/invariant/{PoolAccounting,AaveCustody}.t.sol.
pragma solidity ^0.8.28;

import { SealPoolBase } from "./SealPoolBase.sol";
import { SealPool } from "../../src/contracts/seal/pool/SealPool.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";
import { RevertingReceiver } from "./mocks/Receivers.sol";

contract PoolAccountingInvariantTest is SealPoolBase {
    RevertingReceiver internal payee;
    uint256 internal tokenPosition;
    uint256 internal ethShares;
    uint256 internal tokenShares;
    uint256 internal deferred;
    uint256 internal donatedEth;
    uint256 internal donatedTokens;
    bytes32[] internal spent;
    bytes32[] internal roots;
    mapping(bytes32 => uint256) internal rootTimes;

    function setUp() public override {
        super.setUp();
        payee = new RevertingReceiver();
        tokenPosition = idOf(address(token), 0);
        vm.warp(1 weeks);
        actDeposit(false, 1 ether);
        actDeposit(true, 1 ether);
        bytes4[] memory actions = new bytes4[](5);
        actions[0] = this.actDeposit.selector;
        actions[1] = this.actWithdraw.selector;
        actions[2] = this.actClaim.selector;
        actions[3] = this.actDonate.selector;
        actions[4] = this.actClaimFor.selector;
        targetContract(address(this));
        targetSelector(FuzzSelector({ addr: address(this), selectors: actions }));
    }

    function actDeposit(bool erc20, uint256 seed) public {
        uint256 amount = bound(seed, 1, 0.1 ether);
        if (erc20) {
            assertEq(depositToken(alice, amount, 0), amount);
            tokenShares += amount;
        } else {
            assertEq(depositEth(alice, amount), amount);
            ethShares += amount;
        }
    }

    function actWithdraw(bool erc20, bool defer, uint256 seed) external {
        uint256 available = erc20 ? tokenShares : ethShares;
        if (available == 0) return;
        uint256 amount = bound(seed, 1, available);
        vm.warp(vm.getBlockTimestamp() + 1);
        TransactPV.Statement memory spend = newStatement(erc20 ? tokenPosition : 0, amount);
        if (rootTimes[spend.root] == 0) {
            roots.push(spend.root);
            rootTimes[spend.root] = vm.getBlockTimestamp();
        }
        address destination = !erc20 && defer ? address(payee) : recipient;
        TransactPV.Ctx memory context = spendContext(destination, relayer, 0);
        assertFalse(pool.nullifierSpent(spend.nullifiers[0]));
        assertFalse(pool.nullifierSpent(spend.nullifiers[1]));
        send(encodeStatement(spend, context), context);
        spent.push(spend.nullifiers[0]);
        spent.push(spend.nullifiers[1]);
        if (erc20) {
            tokenShares -= amount;
        } else {
            ethShares -= amount;
            if (defer) deferred += amount;
        }
    }

    function actClaim() external {
        if (deferred == 0) return;
        uint256 before = address(payee).balance;
        payee.setOpen(true);
        payee.claimFrom(pool);
        payee.setOpen(false);
        assertEq(address(payee).balance - before, deferred);
        deferred = 0;
    }

    /// A third party pushes the credit: in full if the payee accepts ETH, otherwise it stays.
    function actClaimFor(bool open) external {
        if (deferred == 0) return;
        uint256 before = address(payee).balance;
        if (!open) {
            vm.expectRevert(SealPool.TransferFailed.selector);
            vm.prank(bob);
            pool.claimFor(address(payee));
            return;
        }
        payee.setOpen(true);
        vm.prank(bob);
        pool.claimFor(address(payee));
        payee.setOpen(false);
        assertEq(address(payee).balance - before, deferred);
        deferred = 0;
    }

    function actDonate(uint256 seed) external {
        uint256 amount = bound(seed, 1, 0.1 ether);
        vm.deal(address(pool), address(pool).balance + amount);
        vm.prank(alice);
        assertTrue(token.transfer(address(pool), amount));
        donatedEth += amount;
        donatedTokens += amount;
    }

    function invariant_idle_backing_includes_pending_payouts() public view {
        assertEq(pool.totalShares(0), ethShares);
        assertEq(pool.totalShares(tokenPosition), tokenShares);
        assertEq(pool.pending(address(payee)), deferred);
        assertEq(address(pool).balance, ethShares + deferred + donatedEth);
        assertEq(token.balanceOf(address(pool)), tokenShares + donatedTokens);
    }

    function invariant_committed_roots_and_spent_nullifiers_persist() public view {
        for (uint256 i = 0; i < roots.length; ++i) {
            assertEq(pool.rootTime(roots[i]), rootTimes[roots[i]]);
        }
        for (uint256 i = 0; i < spent.length; ++i) {
            assertTrue(pool.nullifierSpent(spent[i]));
        }
    }
}

contract AaveCustodyInvariantTest is SealPoolBase {
    uint256 internal position;
    uint256 internal shares;
    uint256 internal scaledAssets;
    uint256 internal index;

    function setUp() public override {
        super.setUp();
        position = idOf(address(token), 1);
        index = RAY;
        actSupply(1 ether);
        bytes4[] memory actions = new bytes4[](4);
        actions[0] = this.actSupply.selector;
        actions[1] = this.actRedeem.selector;
        actions[2] = this.actAccrueYield.selector;
        actions[3] = this.actRejectPausedWithdrawal.selector;
        targetContract(address(this));
        targetSelector(FuzzSelector({ addr: address(this), selectors: actions }));
    }

    function actSupply(uint256 seed) public {
        uint256 amount = bound(seed, 0.01 ether, 1 ether);
        uint256 issued = amount * (shares + 1e6) / (assets() + 1);
        assertEq(depositToken(alice, amount, 1), issued);
        shares += issued;
        scaledAssets += amount * RAY / index;
    }

    function actRedeem(uint256 seed) external {
        if (shares == 0) return;
        uint256 burned = bound(seed, shares / 10 + 1, shares);
        uint256 amount = burned * (assets() + 1) / (shares + 1e6);
        if (amount == 0) return;
        uint256 received = token.balanceOf(recipient);
        withdraw(position, burned, recipient, relayer, 0);
        assertEq(token.balanceOf(recipient) - received, amount);
        shares -= burned;
        scaledAssets -= (amount * RAY + index - 1) / index;
    }

    function actAccrueYield(uint256 seed) external {
        uint256 before = assets();
        index += bound(seed, 1, RAY / 100);
        aave.setLiquidityIndex(address(token), index);
        token.mint(address(aave), assets() - before);
    }

    function actRejectPausedWithdrawal() external {
        if (shares == 0 || shares * (assets() + 1) / (shares + 1e6) == 0) return;
        TransactPV.Statement memory spend = newStatement(position, shares);
        TransactPV.Ctx memory context = spendContext(recipient, relayer, 0);
        uint256[76] memory values = encodeStatement(spend, context);
        uint256 leaves = pool.nextIndex();
        aave.setPaused(true);
        vm.expectRevert();
        send(values, context);
        aave.setPaused(false);
        assertFalse(pool.nullifierSpent(spend.nullifiers[0]));
        assertEq(pool.nextIndex(), leaves);
    }

    function invariant_aave_share_backing_matches_reserve_custody() public view {
        assertEq(pool.totalShares(position), shares);
        assertEq(aToken.scaledBalanceOf(address(pool)), scaledAssets);
        assertEq(aToken.balanceOf(address(pool)), assets());
        assertGe(token.balanceOf(address(aave)), assets());
        assertEq(token.balanceOf(address(pool)), 0);
        assertEq(token.allowance(address(pool), address(aave)), 0);
    }

    function assets() internal view returns (uint256) {
        return scaledAssets * index / RAY;
    }
}
