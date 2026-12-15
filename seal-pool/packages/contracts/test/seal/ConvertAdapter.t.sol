// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { console } from "forge-std/Test.sol";
import { SealPoolBase } from "./SealPoolBase.sol";
import { SealPool } from "../../src/contracts/seal/pool/SealPool.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";
import { ConvertAdapter } from "../../src/contracts/seal/adapters/ConvertAdapter.sol";
import { NoReturnToken } from "./mocks/MockERC20.sol";

/// ConvertAdapter over the mock verifier and mock Aave: idle <-> Aave for an ERC-20 and for ETH,
/// with yield, a relayer fee, a USDT-style token, and every binding the proof carries.
contract ConvertAdapterTest is SealPoolBase {
    ConvertAdapter internal conv;
    uint256 internal tIdle;
    uint256 internal tAave;
    uint256 internal eIdle;
    uint256 internal eAave;

    struct Call {
        uint256[124] pv;
        address relayer;
        uint256 fee;
        uint256 to;
        bytes32 pre;
        bytes32 memoHash;
        bytes32 hint;
        uint256 expiry;
    }

    function setUp() public override {
        super.setUp();
        conv = new ConvertAdapter(pool);
        tIdle = idOf(address(token), 0);
        tAave = idOf(address(token), 1);
        eIdle = idOf(address(0), 0);
        eAave = idOf(address(0), 1);
        depositToken(alice, 100e18, 0);
        depositToken(alice, 100e18, 1);
        depositEth(alice, 4 ether);
        vm.prank(alice);
        pool.deposit{ value: 4 ether }(address(0), 4 ether, digest(nonce++), 1, bytes32(0));
    }

    /// The owner's proof: `publicOut = shares` of `from`, ctx bound to the adapter and the
    /// conversion hash of `(to, pre)`.
    function call_(uint256 from, uint256 shares, uint256 to, address rel, uint256 fee)
        internal
        returns (Call memory c)
    {
        c.relayer = rel;
        c.fee = fee;
        c.to = to;
        c.pre = digest(nonce++);
        c.memoHash = keccak256("convert memo");
        c.expiry = block.timestamp + 1 hours;
        TransactPV.Ctx memory x = TransactPV.Ctx(
            address(conv), rel, fee, conv.convertHash(to, c.pre), c.memoHash, c.hint, c.expiry
        );
        c.pv = pvOf(stmt(from, shares), x);
    }

    function run(Call memory c) internal returns (bytes32 cm, uint256 shares) {
        return
            conv.convert(hex"", c.pv, c.relayer, c.fee, c.to, c.pre, c.memoHash, c.hint, c.expiry);
    }

    function assertClean(address t) internal view {
        if (t == address(0)) {
            assertEq(address(conv).balance, 0);
        } else {
            assertEq(token.balanceOf(address(conv)), 0);
            assertEq(token.allowance(address(conv), address(pool)), 0);
        }
    }

    function test_idle_to_aave() public {
        Call memory c = call_(tIdle, 40e18, tAave, address(0), 0);
        uint256 expect = pool.previewDeposit(address(token), 1, 40e18);
        bytes32 cmWant = pool.noteCommitment(tAave, expect, c.pre);
        vm.expectEmit(address(conv));
        emit ConvertAdapter.Converted(tIdle, tAave, 40e18, 40e18, expect, cmWant);
        (bytes32 cm, uint256 shares) = run(c);
        assertEq(cm, cmWant);
        assertEq(shares, expect);
        assertEq(pool.totalShares(tIdle), 60e18);
        assertEq(token.balanceOf(address(pool)), 60e18);
        assertEq(aToken.balanceOf(address(pool)), 140e18);
        assertClean(address(token));
        // nf0, nf1 spent; two change notes and the converted note appended.
        assertTrue(pool.nullifierSpent(TransactPVMem.nf(c.pv, 0)));
    }

    function test_aave_to_idle_with_yield() public {
        // 10% yield on the Aave reserve.
        aave.setLiquidityIndex(address(token), RAY * 11 / 10);
        token.mint(address(aave), 10e18);
        uint256 s = pool.totalShares(tAave) / 4;
        Call memory c = call_(tAave, s, tIdle, address(0), 0);
        uint256 amount = pool.previewRedeem(tAave, s);
        assertApproxEqAbs(amount, 27.5e18, 1e6);
        (bytes32 cm, uint256 shares) = run(c);
        assertEq(shares, amount);
        assertEq(cm, pool.noteCommitment(tIdle, amount, c.pre));
        assertEq(pool.totalShares(tIdle), 100e18 + amount);
        assertClean(address(token));
    }

    function testFuzz_conversion_burns_only_input_and_credits_quoted_amount(
        uint256 amountSeed,
        uint256 redemptionSeed
    ) public {
        uint256 idleBefore = pool.totalShares(tIdle);
        uint256 aaveBefore = pool.totalShares(tAave);
        uint256 amount = bound(amountSeed, 1, idleBefore);
        uint256 expectedCredit = pool.previewDeposit(address(token), 1, amount);
        (, uint256 credit) = run(call_(tIdle, amount, tAave, address(0), 0));
        assertEq(credit, expectedCredit);
        assertEq(pool.totalShares(tIdle), idleBefore - amount);
        assertEq(pool.totalShares(tAave), aaveBefore + credit);
        assertClean(address(token));

        uint256 burn = bound(redemptionSeed, pool.VIRTUAL_SHARES(), aaveBefore + credit);
        uint256 expectedAssets = pool.previewRedeem(tAave, burn);
        (, uint256 returnedShares) = run(call_(tAave, burn, tIdle, address(0), 0));
        assertEq(returnedShares, expectedAssets);
        assertEq(pool.totalShares(tIdle), idleBefore - amount + expectedAssets);
        assertEq(pool.totalShares(tAave), aaveBefore + credit - burn);
        assertEq(token.balanceOf(address(pool)), idleBefore - amount + expectedAssets);
        assertClean(address(token));
    }

    function test_eth_both_ways() public {
        Call memory c = call_(eIdle, 1 ether, eAave, address(0), 0);
        uint256 expect = pool.previewDeposit(address(0), 1, 1 ether);
        (, uint256 shares) = run(c);
        assertEq(shares, expect);
        assertEq(address(pool).balance, 3 ether);
        assertEq(aWeth.balanceOf(address(pool)), 5 ether);
        assertClean(address(0));

        uint256 s = pool.totalShares(eAave) / 5;
        uint256 amount = pool.previewRedeem(eAave, s);
        c = call_(eAave, s, eIdle, address(0), 0);
        (, shares) = run(c);
        assertEq(shares, amount);
        assertEq(address(pool).balance, 3 ether + amount);
        assertEq(pool.totalShares(eIdle), 3 ether + amount);
        assertClean(address(0));
    }

    function test_relayer_fee() public {
        Call memory c = call_(tIdle, 40e18, tAave, relayer, 1e18);
        uint256 expect = pool.previewDeposit(address(token), 1, 39e18);
        vm.prank(relayer);
        (, uint256 shares) = run(c);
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
            run(call_(from, 10e6, idOf(address(usdt), 1), address(0), 0));
            assertEq(usdt.allowance(address(conv), address(pool)), 0);
            assertEq(usdt.balanceOf(address(conv)), 0);
        }
        assertEq(pool.totalShares(from), 80e6);
    }

    function test_rejects_bad_shapes() public {
        Call memory c = call_(tIdle, 40e18, tIdle, address(0), 0);
        vm.expectRevert(ConvertAdapter.NotTheOtherMode.selector);
        run(c);
        c = call_(tIdle, 40e18, idOf(address(0), 1), address(0), 0);
        vm.expectRevert(ConvertAdapter.NotTheOtherMode.selector);
        run(c);
        c = call_(tIdle, 0, tAave, address(0), 0);
        vm.expectRevert(ConvertAdapter.NothingWithdrawn.selector);
        run(c);
        c = call_(tIdle, 40e18, tAave, address(0), 1e18);
        vm.expectRevert(ConvertAdapter.FeeWithoutRelayer.selector);
        run(c);
        // The whole publicOut as the relayer's fee: nothing left to convert.
        c = call_(tIdle, 40e18, tAave, relayer, 40e18);
        vm.expectRevert(ConvertAdapter.NothingWithdrawn.selector);
        run(c);
    }

    /// The proof binds the target position, the precommitment, the adapter and the ctx.
    function test_binding() public {
        Call memory c = call_(tIdle, 40e18, tAave, address(0), 0);
        bytes32 pre = c.pre;
        c.pre = digest(nonce++);
        vm.expectRevert(SealPool.ContextMismatch.selector);
        run(c);
        c.pre = pre;
        bytes32 memo = c.memoHash;
        c.memoHash = bytes32(uint256(1));
        vm.expectRevert(SealPool.ContextMismatch.selector);
        run(c);
        c.memoHash = memo;
        // Run directly by anyone else, the recipient differs.
        bytes32 h = conv.convertHash(c.to, c.pre);
        vm.expectRevert(SealPool.ContextMismatch.selector);
        pool.transactForAction(hex"", c.pv, address(0), 0, h, c.memoHash, c.hint, c.expiry);
        vm.expectRevert(SealPool.ActionUnsupported.selector);
        pool.transact(hex"", c.pv, address(conv), address(0), 0, h, c.memoHash, c.hint, c.expiry);
        run(c);
        vm.expectRevert(SealPool.AlreadySpent.selector);
        run(c);
    }

    function test_expired() public {
        Call memory c = call_(tIdle, 40e18, tAave, address(0), 0);
        vm.warp(c.expiry + 1);
        vm.expectRevert(SealPool.Expired.selector);
        run(c);
    }

    function test_rejects_stray_eth_and_no_code() public {
        vm.deal(address(this), 1 ether);
        (bool ok,) = address(conv).call{ value: 1 }("");
        assertFalse(ok);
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
            Call memory c = call_(tIdle, 1e18, tAave, address(0), 0);
            uint256 g = gasleft();
            run(c);
            sum[0] += g - gasleft();
            c = call_(tAave, 1e18, tIdle, address(0), 0);
            g = gasleft();
            run(c);
            sum[1] += g - gasleft();
            c = call_(eIdle, 0.1 ether, eAave, address(0), 0);
            g = gasleft();
            run(c);
            sum[2] += g - gasleft();
            c = call_(eAave, 0.1 ether, eIdle, address(0), 0);
            g = gasleft();
            run(c);
            sum[3] += g - gasleft();
        }
        console.log("convert: ERC-20 idle -> Aave", sum[0] / 8);
        console.log("convert: ERC-20 Aave -> idle", sum[1] / 8);
        console.log("convert: ETH idle -> Aave   ", sum[2] / 8);
        console.log("convert: ETH Aave -> idle   ", sum[3] / 8);
    }
}

/// Nullifier `k` of in-memory public values (TransactPV reads calldata only).
library TransactPVMem {
    function nf(uint256[124] memory pv, uint256 k) internal pure returns (bytes32) {
        uint256 x;
        for (uint256 i = 0; i < 8; ++i) {
            x = (x << 32) | pv[8 + 8 * k + i];
        }
        return bytes32(x);
    }
}
