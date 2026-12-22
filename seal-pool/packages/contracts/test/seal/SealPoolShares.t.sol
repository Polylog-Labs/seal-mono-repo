// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { SealPoolBase } from "./SealPoolBase.sol";
import { SealPool } from "../../src/contracts/seal/pool/SealPool.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";

/// Aave share accounting: yield accrual, rounding, and the inflation-attack guard.
contract SealPoolSharesTest is SealPoolBase {
    uint256 internal id;

    function setUp() public override {
        super.setUp();
        id = idOf(address(token), 1);
    }

    /// Raise the reserve's liquidity index and fund the yield (the borrowers' interest).
    function accrue(uint256 bps) internal {
        uint256 idx = aave.liquidityIndex(address(token));
        uint256 next = idx * (10_000 + bps) / 10_000;
        uint256 supplied = token.balanceOf(address(aave));
        aave.setLiquidityIndex(address(token), next);
        token.mint(address(aave), supplied * (next - idx) / idx + 1);
    }

    /// Same exact-debit example as SealPool.Example.splitDeposit at the par index.
    function test_partial_redemptions_match_lean_example() public {
        uint256 issued = depositToken(alice, 100, 1);
        assertEq(issued, 100_000_000);
        assertEq(pool.previewRedeem(id, issued), 100);
        withdraw(id, 40_500_000, recipient, relayer, 0);
        assertEq(token.balanceOf(recipient), 40);
        assertEq(pool.previewRedeem(id, 59_500_000), 59);
        withdraw(id, 59_500_000, recipient, relayer, 0);
        assertEq(token.balanceOf(recipient), 99);
        assertEq(pool.totalShares(id), 0);
        assertEq(aToken.balanceOf(address(pool)), 1);
    }

    function test_reserve_sees_burn_before_both_payments() public {
        uint256 issued = depositToken(alice, 100, 1);
        aave.observeSupply(id);
        withdraw(id, issued / 2, recipient, relayer, 3);
        assertEq(aave.supplyAtWithdrawal(0), issued / 2);
        assertEq(aave.supplyAtWithdrawal(1), issued / 2);
        assertEq(token.balanceOf(recipient), 47);
        assertEq(token.balanceOf(relayer), 3);
    }

    function test_yield_accrues_to_holders() public {
        uint256 a = depositToken(alice, 100e18, 1);
        accrue(1000); // +10%
        assertApproxEqAbs(pool.previewRedeem(id, a), 110e18, 1);
        // A later depositor buys in at the new rate: ~ the same shares for 110 tokens.
        uint256 b = depositToken(bob, 110e18, 1);
        assertApproxEqRel(b, a, 1e9);
        withdraw(id, a, alice, relayer, 0);
        assertApproxEqAbs(token.balanceOf(alice), 1e30 - 100e18 + 110e18, 2);
        accrue(500); // +5% on bob's 110
        withdraw(id, b, bob, relayer, 0);
        assertApproxEqAbs(token.balanceOf(bob), 1e30 - 110e18 + 115.5e18, 3);
        assertEq(pool.totalShares(id), 0);
        // What is left is rounding dust, never a shortfall.
        assertLe(aToken.balanceOf(address(pool)), 3);
    }

    /// Any interleaving of deposits, yield and withdrawals: no payout ever exceeds what the
    /// pool holds (the mock's burn would underflow), and no depositor gets more than their
    /// fair share.
    function testFuzz_rounding_never_overpays(uint256 seed) public {
        uint256[8] memory shares;
        uint256[8] memory amounts;
        uint256 n;
        for (uint256 step = 0; step < 24; ++step) {
            uint256 r = uint256(keccak256(abi.encode(seed, step)));
            uint256 op = r % 4;
            if (op <= 1 && n < 8) {
                uint256 amount = 1 + (r >> 8) % 1e24;
                if (pool.previewDeposit(address(token), 1, amount) == 0) continue;
                amounts[n] = amount;
                shares[n++] = depositToken(alice, amount, 1);
            } else if (op == 2) {
                accrue((r >> 8) % 300);
            } else if (n > 0) {
                uint256 k = (r >> 8) % n;
                if (shares[k] == 0) continue;
                uint256 held = aToken.balanceOf(address(pool));
                uint256 quoted = pool.previewRedeem(id, shares[k]);
                assertLe(quoted, held, "quote within holdings");
                if (quoted == 0) {
                    // Dust that redeems for nothing is kept, not burned (issue #8).
                    vm.expectRevert(SealPool.AaveRedeemsZero.selector);
                    withdraw(id, shares[k], recipient, relayer, 0);
                    continue;
                }
                uint256 before = token.balanceOf(recipient);
                withdraw(id, shares[k], recipient, relayer, 0);
                assertEq(token.balanceOf(recipient) - before, quoted);
                shares[k] = 0;
            }
        }
        // Everyone left exits; the last one is still fully paid. Notes that redeem for nothing
        // stay (issue #8), so only they may remain.
        uint256 kept;
        for (uint256 k = 0; k < n; ++k) {
            if (shares[k] == 0) continue;
            uint256 quoted = pool.previewRedeem(id, shares[k]);
            assertLe(quoted, aToken.balanceOf(address(pool)));
            if (quoted == 0) kept += shares[k];
            else withdraw(id, shares[k], recipient, relayer, 0);
        }
        assertEq(pool.totalShares(id), kept);
    }

    /// A second depositor buys at the accrued price, then splits a redemption with a relayer.
    /// Check both floors by cross multiplication, using the holdings before each operation.
    function testFuzz_yield_quotes_and_fee_split(uint80 first, uint80 second, uint16 bps, uint80 feeSeed)
        public
    {
        uint256 initial = depositToken(alice, uint256(first) + 1, 1);
        accrue(bps % 5000);
        // Leave room for rounding in the mock reserve so the redemption is positive.
        // One scaled unit bounds the mock's rounding loss on each reserve movement.
        // Compare the first holder's quote at the same index across each call.
        uint256 loss = (aave.liquidityIndex(address(token)) + 1e27 - 1) / 1e27;
        uint256 beforeSupply = pool.previewRedeem(id, initial);
        uint256 amount = uint256(second) + 10;
        uint256 held = aToken.balanceOf(address(pool));
        uint256 quoted = pool.previewDeposit(address(token), 1, amount);
        assertFloor(quoted, amount * (initial + 1e6), held + 1);
        uint256 minted = depositToken(bob, amount, 1);
        assertEq(minted, quoted);
        assertEq(pool.totalShares(id), initial + minted);
        uint256 beforeBurn = pool.previewRedeem(id, initial);
        assertLe(beforeSupply, beforeBurn + loss, "incumbent after supply");

        held = aToken.balanceOf(address(pool));
        uint256 assets = pool.previewRedeem(id, minted);
        assertFloor(assets, minted * (held + 1), initial + minted + 1e6);
        uint256 fee = bound(feeSeed, 0, assets);
        uint256 idx = aave.liquidityIndex(address(token));
        uint256 scaled = aToken.scaledBalanceOf(address(pool));
        uint256 maximum = (assets * RAY + idx - 1) / idx;
        uint256 feeUnits = (fee * RAY + idx - 1) / idx;
        if (assets > fee && maximum == feeUnits) {
            // A split would consume the entire budget without paying the receiver.
            TransactPV.Ctx memory context = spendContext(recipient, relayer, fee);
            uint256[76] memory values = encodeStatement(newStatement(id, minted), context);
            vm.expectRevert(SealPool.AaveRedeemsZero.selector);
            send(values, context);
            assertEq(aToken.scaledBalanceOf(address(pool)), scaled);
            assertEq(pool.totalShares(id), initial + minted);
            return;
        }
        uint256 paid = pool.previewPayout(id, minted, recipient, relayer, fee);
        withdraw(id, minted, recipient, relayer, fee);
        assertEq(token.balanceOf(recipient), paid - fee);
        assertEq(token.balanceOf(relayer), fee);
        assertLe(paid, assets);
        assertLe(assets - paid, loss);
        assertLe(scaled - aToken.scaledBalanceOf(address(pool)), maximum);
        if (paid != assets) {
            assertLt((maximum - feeUnits) * idx, (paid - fee + 1) * RAY, "largest payable net");
        }
        assertEq(pool.totalShares(id), initial);
        assertLe(beforeBurn, pool.previewRedeem(id, initial) + loss, "incumbent after burn");
    }

    /// ScaledReserve.History.exit. Hold Alice's shares fixed through Bob's supplies
    /// and burns. Compare the rounded quote and both balances at each prefix.
    function testFuzz_scaled_history_exit(uint80 principal, uint256 seed) public {
        uint256 initial = uint256(principal) + 100;
        uint256 fixedShares = depositToken(alice, initial, 1);
        uint256 cost;
        for (uint256 step; step < 6; ++step) {
            uint256 r = uint256(keccak256(abi.encode(seed, step)));
            accrue(r % 2000);
            uint256 idx = aave.liquidityIndex(address(token));
            uint256 amount = 100 + ((r >> 32) % 1e24);
            uint256 scaled = aToken.scaledBalanceOf(address(pool));
            uint256 minted = depositToken(bob, amount, 1);
            assertEq(aToken.scaledBalanceOf(address(pool)), scaled + amount * 1e27 / idx);
            cost += (idx + 1e27 - 1) / 1e27;
            assertLe(initial, pool.previewRedeem(id, fixedShares) + cost);

            // A burn can be at a different index from its corresponding supply.
            accrue((r >> 16) % 2000);
            idx = aave.liquidityIndex(address(token));
            uint256 paid = pool.previewRedeem(id, minted);
            scaled = aToken.scaledBalanceOf(address(pool));
            uint256 debit = (paid * 1e27 + idx - 1) / idx;
            assertLe(debit, scaled);
            uint256 fee = (r >> 128) % (paid / 2 + 1);
            uint256 bobBefore = token.balanceOf(bob);
            uint256 feeBefore = token.balanceOf(relayer);
            withdraw(id, minted, bob, relayer, fee);
            uint256 net = token.balanceOf(bob) - bobBefore;
            assertLe(net + fee, paid);
            assertEq(token.balanceOf(relayer) - feeBefore, fee);
            assertGe(aToken.scaledBalanceOf(address(pool)), scaled - debit);
            assertEq(scaled - aToken.scaledBalanceOf(address(pool)),
                (net * RAY + idx - 1) / idx + (fee * RAY + idx - 1) / idx);
            cost += (idx + 1e27 - 1) / 1e27;
            assertLe(initial, pool.previewRedeem(id, fixedShares) + cost);
        }

        assertEq(pool.totalShares(id), fixedShares);
        assertGt(initial, cost);
        uint256 quote = pool.previewRedeem(id, fixedShares);
        assertGe(quote, initial - cost);
        assertLe(quote, aToken.balanceOf(address(pool)));
        uint256 before = token.balanceOf(alice);
        withdraw(id, fixedShares, alice, relayer, 0);
        assertEq(token.balanceOf(alice) - before, quote);
        assertEq(pool.totalShares(id), 0);
    }

    function assertFloor(uint256 value, uint256 numerator, uint256 denominator) private pure {
        assertLe(value * denominator, numerator);
        assertGt((value + 1) * denominator, numerator);
    }

    /// The deposit rounds down: a deposit never gets shares worth more than it paid.
    function testFuzz_deposit_rounds_down(uint96 first, uint96 second, uint16 bps) public {
        vm.assume(first > 0 && second > 0);
        depositToken(alice, first, 1);
        accrue(bps % 5000);
        if (pool.previewDeposit(address(token), 1, second) == 0) return;
        uint256 secondShares = depositToken(bob, second, 1);
        assertLe(pool.previewRedeem(id, secondShares), second);
    }

    /// Classic ERC-4626 inflation: the first depositor mints 1 wei of shares-worth, donates a
    /// large aToken balance to the pool, and hopes the victim's deposit rounds to ~0 shares.
    function test_inflation_attack_is_unprofitable() public {
        address attacker = makeAddr("attacker");
        token.mint(attacker, 1e30);
        vm.startPrank(attacker);
        token.approve(address(pool), type(uint256).max);
        (, uint256 atkShares) = pool.deposit(address(token), 1, digest(1), 1, bytes32(0));
        // Donate 100 tokens of aTokens straight to the pool.
        token.approve(address(aave), type(uint256).max);
        aave.supply(address(token), 100e18, attacker, 0);
        require(aToken.transfer(address(pool), 100e18));
        vm.stopPrank();

        uint256 victim = depositToken(bob, 100e18, 1);
        assertGt(victim, 0);
        // The victim keeps essentially all of its deposit (here: more, half the donation).
        assertGe(pool.previewRedeem(id, victim), 100e18 * 999_999 / 1_000_000);
        // The attacker gets back less than it put in.
        assertLt(pool.previewRedeem(id, atkShares), 100e18 + 1);
    }

    /// A deposit too small for the inflated rate reverts instead of minting zero shares.
    function test_zero_shares_rejected() public {
        depositToken(alice, 1, 1);
        vm.startPrank(alice);
        token.approve(address(aave), type(uint256).max);
        aave.supply(address(token), 1e24, alice, 0);
        require(aToken.transfer(address(pool), 1e24));
        vm.stopPrank();
        // Reject the quote before the reserve can reject the supply.
        aave.setPaused(true);
        // rate: (1e6 + 1e6) / (1e24 + 2) per token unit
        vm.prank(bob);
        vm.expectRevert(SealPool.ZeroShares.selector);
        pool.deposit(address(token), 1e17, digest(2), 1, bytes32(0));
    }

    /// Issue #8: positive shares that redeem for 0 assets revert the direct withdrawal, so the
    /// note's nullifiers stay unspent and its shares outstanding; a positive redemption of the
    /// same note still settles.
    function test_aave_zero_redemption_keeps_note() public {
        uint256 shares = depositToken(alice, 1, 1); // 1 token unit: ~10^6 shares
        assertGt(shares, 1);
        assertEq(pool.previewRedeem(id, 1), 0);
        TransactPV.Ctx memory context = spendContext(recipient, relayer, 0);
        TransactPV.Statement memory statement = newStatement(id, 1);
        uint256[76] memory values = encodeStatement(statement, context);
        vm.expectRevert(SealPool.AaveRedeemsZero.selector);
        send(values, context);
        assertFalse(pool.nullifierSpent(statement.nullifiers[0]));
        assertFalse(pool.nullifierSpent(statement.nullifiers[1]));
        assertEq(pool.totalShares(id), shares);
        // The same note (same nullifiers) spends for a positive amount.
        statement.publicOut = shares;
        send(encodeStatement(statement, context), context);
        assertTrue(pool.nullifierSpent(statement.nullifiers[0]));
        assertEq(pool.totalShares(id), 0);
        assertEq(token.balanceOf(recipient), 1);
    }
}
