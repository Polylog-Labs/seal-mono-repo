// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { console } from "forge-std/Test.sol";
import { SealPoolBase } from "./SealPoolBase.sol";
import { SealPool } from "../../src/contracts/seal/pool/SealPool.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";
import { ConvertAdapter } from "../../src/contracts/seal/adapters/ConvertAdapter.sol";
import { NoReturnToken } from "./mocks/MockERC20.sol";

/// @dev Exercise conversions in both directions with ETH, ERC-20s and mock Aave yield.
contract ConvertAdapterTest is SealPoolBase {
    ConvertAdapter internal converter;
    uint256 internal idleToken;
    uint256 internal aaveToken;
    uint256 internal idleEth;
    uint256 internal aaveEth;

    struct Call {
        uint256[76] pv;
        address relayer;
        uint256 fee;
        uint256 to;
        bytes32 precommitment;
        bytes32 memoHash;
        bytes32 hint;
        uint256 expiry;
    }

    function setUp() public override {
        super.setUp();
        converter = new ConvertAdapter(pool);
        idleToken = idOf(address(token), 0);
        aaveToken = idOf(address(token), 1);
        idleEth = idOf(address(0), 0);
        aaveEth = idOf(address(0), 1);
        depositToken(alice, 100e18, 0);
        depositToken(alice, 100e18, 1);
        depositEth(alice, 4 ether);
        vm.prank(alice);
        pool.deposit{ value: 4 ether }(address(0), 4 ether, digest(nonce++), 1, bytes32(0));
    }

    /// Bind the withdrawal to the adapter, target position and output precommitment.
    function buildConversion(uint256 from, uint256 shares, uint256 to, address feeRecipient, uint256 fee)
        internal
        returns (Call memory conversion)
    {
        conversion.relayer = feeRecipient;
        conversion.fee = fee;
        conversion.to = to;
        conversion.precommitment = digest(nonce++);
        conversion.memoHash = keccak256("convert memo");
        conversion.expiry = block.timestamp + 1 hours;
        TransactPV.Ctx memory context = TransactPV.Ctx(
            address(converter),
            feeRecipient,
            fee,
            converter.convertHash(to, conversion.precommitment),
            conversion.memoHash,
            conversion.hint,
            conversion.expiry
        );
        conversion.pv = encodeStatement(newStatement(from, shares), context);
    }

    function run(Call memory conversion) internal returns (bytes32 commitment, uint256 shares) {
        return converter.convert(
            hex"",
            conversion.pv,
            conversion.relayer,
            conversion.fee,
            conversion.to,
            conversion.precommitment,
            conversion.memoHash,
            conversion.hint,
            conversion.expiry
        );
    }

    function assertClean(address asset) internal view {
        if (asset == address(0)) {
            assertEq(address(converter).balance, 0);
        } else {
            assertEq(token.balanceOf(address(converter)), 0);
            assertEq(token.allowance(address(converter), address(pool)), 0);
        }
    }

    function test_idle_to_aave() public {
        Call memory conversion = buildConversion(idleToken, 40e18, aaveToken, address(0), 0);
        uint256 expect = pool.previewDeposit(address(token), 1, 40e18);
        bytes32 expectedCommitment = pool.noteCommitment(aaveToken, expect, conversion.precommitment);
        vm.expectEmit(address(converter));
        emit ConvertAdapter.Converted(idleToken, aaveToken, 40e18, 40e18, expect, expectedCommitment);
        (bytes32 commitment, uint256 shares) = run(conversion);
        assertEq(commitment, expectedCommitment);
        assertEq(shares, expect);
        assertEq(pool.totalShares(idleToken), 60e18);
        assertEq(token.balanceOf(address(pool)), 60e18);
        assertEq(aToken.balanceOf(address(pool)), 140e18);
        assertClean(address(token));
        // nf0, nf1 spent; two change notes and the converted note appended.
        assertTrue(pool.nullifierSpent(nullifierAt(conversion.pv, 0)));
    }

    function test_paused_redeposit_rolls_back_conversion_and_fee() public {
        Call memory conversion = buildConversion(idleToken, 40e18, aaveToken, relayer, 1e18);
        uint256 idle = pool.totalShares(idleToken);
        uint256 lent = pool.totalShares(aaveToken);
        uint256 leaves = pool.nextIndex();
        bytes32 root = pool.currentRoot();
        uint256 credit = pool.previewDeposit(address(token), 1, 39e18);
        aave.setPaused(true);
        vm.expectRevert("paused");
        run(conversion);
        assertEq(pool.currentRoot(), root);
        assertEq(pool.nextIndex(), leaves);
        assertFalse(pool.nullifierSpent(nullifierAt(conversion.pv, 0)));
        assertFalse(pool.nullifierSpent(nullifierAt(conversion.pv, 1)));
        assertEq(pool.totalShares(idleToken), idle);
        assertEq(pool.totalShares(aaveToken), lent);
        assertEq(token.balanceOf(address(pool)), 100e18);
        assertEq(aToken.balanceOf(address(pool)), 100e18);
        assertEq(token.allowance(address(pool), address(aave)), 0);
        assertEq(token.balanceOf(relayer), 0);
        assertClean(address(token));

        aave.setPaused(false);
        (, uint256 shares) = run(conversion);
        assertEq(shares, credit);
        assertEq(pool.nextIndex(), leaves + 4);
        assertEq(pool.totalShares(idleToken), idle - 40e18);
        assertEq(pool.totalShares(aaveToken), lent + credit);
        assertEq(token.balanceOf(relayer), 1e18);
        assertClean(address(token));
    }

    function test_aave_to_idle_with_yield() public {
        // 10% yield on the Aave reserve.
        aave.setLiquidityIndex(address(token), RAY * 11 / 10);
        token.mint(address(aave), 10e18);
        uint256 inputShares = pool.totalShares(aaveToken) / 4;
        Call memory conversion = buildConversion(aaveToken, inputShares, idleToken, address(0), 0);
        uint256 amount = pool.previewRedeem(aaveToken, inputShares);
        assertApproxEqAbs(amount, 27.5e18, 1e6);
        (bytes32 commitment, uint256 shares) = run(conversion);
        assertEq(shares, amount);
        assertEq(commitment, pool.noteCommitment(idleToken, amount, conversion.precommitment));
        assertEq(pool.totalShares(idleToken), 100e18 + amount);
        assertClean(address(token));
    }

    function testFuzz_conversion_burns_only_input_and_credits_quoted_amount(
        uint256 amountSeed,
        uint256 redemptionSeed
    ) public {
        uint256 idleBefore = pool.totalShares(idleToken);
        uint256 aaveBefore = pool.totalShares(aaveToken);
        uint256 amount = bound(amountSeed, 1, idleBefore);
        uint256 expectedCredit = pool.previewDeposit(address(token), 1, amount);
        (, uint256 credit) = run(buildConversion(idleToken, amount, aaveToken, address(0), 0));
        assertEq(credit, expectedCredit);
        assertEq(pool.totalShares(idleToken), idleBefore - amount);
        assertEq(pool.totalShares(aaveToken), aaveBefore + credit);
        assertClean(address(token));

        uint256 burn = bound(redemptionSeed, pool.VIRTUAL_SHARES(), aaveBefore + credit);
        uint256 expectedAssets = pool.previewRedeem(aaveToken, burn);
        (, uint256 returnedShares) = run(buildConversion(aaveToken, burn, idleToken, address(0), 0));
        assertEq(returnedShares, expectedAssets);
        assertEq(pool.totalShares(idleToken), idleBefore - amount + expectedAssets);
        assertEq(pool.totalShares(aaveToken), aaveBefore + credit - burn);
        assertEq(token.balanceOf(address(pool)), idleBefore - amount + expectedAssets);
        assertClean(address(token));
    }

    function test_eth_both_ways() public {
        Call memory conversion = buildConversion(idleEth, 1 ether, aaveEth, address(0), 0);
        uint256 expect = pool.previewDeposit(address(0), 1, 1 ether);
        (, uint256 shares) = run(conversion);
        assertEq(shares, expect);
        assertEq(address(pool).balance, 3 ether);
        assertEq(aWeth.balanceOf(address(pool)), 5 ether);
        assertClean(address(0));

        uint256 inputShares = pool.totalShares(aaveEth) / 5;
        uint256 amount = pool.previewRedeem(aaveEth, inputShares);
        conversion = buildConversion(aaveEth, inputShares, idleEth, address(0), 0);
        (, shares) = run(conversion);
        assertEq(shares, amount);
        assertEq(address(pool).balance, 3 ether + amount);
        assertEq(pool.totalShares(idleEth), 3 ether + amount);
        assertClean(address(0));
    }

    function test_relayer_fee() public {
        Call memory conversion = buildConversion(idleToken, 40e18, aaveToken, relayer, 1e18);
        uint256 expect = pool.previewDeposit(address(token), 1, 39e18);
        vm.prank(relayer);
        (, uint256 shares) = run(conversion);
        assertEq(token.balanceOf(relayer), 1e18);
        assertEq(shares, expect);
        assertEq(aToken.balanceOf(address(pool)), 139e18);
        assertClean(address(token));
    }

    function test_usdt_style_token() public {
        NoReturnToken usdt = new NoReturnToken();
        aave.listReserve(address(usdt));
        list(pool, address(usdt), 0);
        list(pool, address(usdt), 1);
        usdt.mint(alice, 1e24);
        vm.startPrank(alice);
        usdt.approve(address(pool), type(uint256).max);
        pool.deposit(address(usdt), 100e6, digest(nonce++), 0, bytes32(0));
        vm.stopPrank();
        uint256 from = idOf(address(usdt), 0);
        for (uint256 i = 0; i < 2; ++i) {
            run(buildConversion(from, 10e6, idOf(address(usdt), 1), address(0), 0));
            assertEq(usdt.allowance(address(converter), address(pool)), 0);
            assertEq(usdt.balanceOf(address(converter)), 0);
        }
        assertEq(pool.totalShares(from), 80e6);
    }

    function test_rejects_bad_shapes() public {
        Call memory conversion = buildConversion(idleToken, 40e18, idleToken, address(0), 0);
        vm.expectRevert(ConvertAdapter.NotTheOtherMode.selector);
        run(conversion);
        conversion = buildConversion(idleToken, 40e18, idOf(address(0), 1), address(0), 0);
        vm.expectRevert(ConvertAdapter.NotTheOtherMode.selector);
        run(conversion);
        conversion = buildConversion(idleToken, 0, aaveToken, address(0), 0);
        vm.expectRevert(ConvertAdapter.NothingWithdrawn.selector);
        run(conversion);
        conversion = buildConversion(idleToken, 40e18, aaveToken, address(0), 1e18);
        vm.expectRevert(ConvertAdapter.FeeWithoutRelayer.selector);
        run(conversion);
        // The whole publicOut as the relayer's fee: nothing left to convert.
        conversion = buildConversion(idleToken, 40e18, aaveToken, relayer, 40e18);
        vm.expectRevert(ConvertAdapter.NothingWithdrawn.selector);
        run(conversion);
    }

    /// The proof binds the target position, the precommitment, the adapter and the ctx.
    function test_binding() public {
        Call memory conversion = buildConversion(idleToken, 40e18, aaveToken, address(0), 0);
        bytes32 precommitment = conversion.precommitment;
        conversion.precommitment = digest(nonce++);
        vm.expectRevert(SealPool.ContextMismatch.selector);
        run(conversion);
        conversion.precommitment = precommitment;
        bytes32 memo = conversion.memoHash;
        conversion.memoHash = bytes32(uint256(1));
        vm.expectRevert(SealPool.ContextMismatch.selector);
        run(conversion);
        conversion.memoHash = memo;
        // Run directly by anyone else, the recipient differs.
        bytes32 actionHash = converter.convertHash(conversion.to, conversion.precommitment);
        vm.expectRevert(SealPool.ContextMismatch.selector);
        pool.transactForAction(
            hex"", conversion.pv, address(0), 0, actionHash, conversion.memoHash, conversion.hint, conversion.expiry
        );
        vm.expectRevert(SealPool.ActionUnsupported.selector);
        pool.transact(
            hex"",
            conversion.pv,
            address(converter),
            address(0),
            0,
            actionHash,
            conversion.memoHash,
            conversion.hint,
            conversion.expiry
        );
        run(conversion);
        vm.expectRevert(SealPool.AlreadySpent.selector);
        run(conversion);
    }

    function test_expired() public {
        Call memory conversion = buildConversion(idleToken, 40e18, aaveToken, address(0), 0);
        vm.warp(conversion.expiry + 1);
        vm.expectRevert(SealPool.Expired.selector);
        run(conversion);
    }

    function test_rejects_stray_eth_and_no_code() public {
        vm.deal(address(this), 1 ether);
        (bool success,) = address(converter).call{ value: 1 }("");
        assertFalse(success);
        vm.expectRevert(ConvertAdapter.NoCode.selector);
        new ConvertAdapter(SealPool(payable(address(0xdead))));
    }

    /// Gas of `convert` with the mock verifier and mock Aave (verification excluded), warm
    /// positions; mean of 8 runs (leaf inserts vary with the tree).
    function test_gas_convert() public {
        uint256[4] memory sum;
        for (uint256 r = 0; r < 8; ++r) {
            // A 13th leaf per run rotates each flow through the tree positions.
            depositToken(bob, 1e18, 0);
            Call memory conversion = buildConversion(idleToken, 1e18, aaveToken, address(0), 0);
            uint256 gasBefore = gasleft();
            run(conversion);
            sum[0] += gasBefore - gasleft();
            conversion = buildConversion(aaveToken, 1e18, idleToken, address(0), 0);
            gasBefore = gasleft();
            run(conversion);
            sum[1] += gasBefore - gasleft();
            conversion = buildConversion(idleEth, 0.1 ether, aaveEth, address(0), 0);
            gasBefore = gasleft();
            run(conversion);
            sum[2] += gasBefore - gasleft();
            conversion = buildConversion(aaveEth, 0.1 ether, idleEth, address(0), 0);
            gasBefore = gasleft();
            run(conversion);
            sum[3] += gasBefore - gasleft();
        }
        console.log("convert: ERC-20 idle -> Aave", sum[0] / 8);
        console.log("convert: ERC-20 Aave -> idle", sum[1] / 8);
        console.log("convert: ETH idle -> Aave   ", sum[2] / 8);
        console.log("convert: ETH Aave -> idle   ", sum[3] / 8);
    }
}
