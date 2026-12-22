// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { console } from "forge-std/Test.sol";
import { SealPool, IWETH } from "../../src/contracts/seal/pool/SealPool.sol";
import { IAaveV3 } from "../../src/contracts/seal/pool/IAaveV3.sol";
import { IRootVerifier } from "../../src/contracts/seal/verifiers/IRootVerifier.sol";
import { BatchSettlement } from "../../src/contracts/seal/settlement/BatchSettlement.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";
import { SealPoolBase } from "./SealPoolBase.sol";

/// A digest-bound stand-in for the root STARK. Exercises the settlement ABI and pool state.
contract DigestVerifier is IRootVerifier {
    function verify(bytes calldata proof, uint256[16] calldata limbs) external pure returns (bool) {
        if (proof.length != 32) return false;
        bytes32 d = abi.decode(proof, (bytes32));
        for (uint256 i; i < 16; ++i) {
            if (limbs[i] != uint8(d[2 * i]) | uint256(uint8(d[2 * i + 1])) << 8) return false;
        }
        return true;
    }
}

/// The batch route (`BatchSettlement.settle` → `SealPool.settleVerified`) under the stand-in
/// verifier, over the mocks of SealPoolBase: each revert and skip rule, fees only for settled
/// slots, and the gas of slot mixes (the real root proof: SealPoolBatch.t.sol).
contract BatchSettlementTest is SealPoolBase {
    BatchSettlement settlement;
    bytes32 constant TAG = "seal/batch";
    bytes32 constant SCOPE_TAG = "seal/scope";
    bytes32 constant CONTEXT_TAG = "seal/transact-ctx-hint";
    uint256 constant E = 1 ether;
    /// Aave shares that redeem for about 10^21 token units here.
    uint256 constant AAVE_SHARES = 1e27;
    uint256 eth;
    uint256 idleToken;
    uint256 aaveToken;

    /// What a slot proves and its side data.
    struct Row {
        uint256 id;
        uint256 publicOut;
        address recipient;
        address relayer;
        uint256 fee;
    }

    function setUp() public override {
        super.setUp();
        settlement = new BatchSettlement(new DigestVerifier());
        pool = new SealPool(
            verifier,
            hasher,
            IAaveV3(address(aave)),
            IWETH(address(weth)),
            address(settlement),
            NO_CONSOLIDATE,
            manager
        );
        list(pool, address(0), 0);
        list(pool, address(token), 0);
        list(pool, address(token), 1);
        vm.prank(alice);
        token.approve(address(pool), type(uint256).max);
        depositEth(alice, 20 ether);
        depositToken(alice, 1e24, 0);
        depositToken(alice, 1e24, 1);
        eth = idOf(address(0), 0);
        idleToken = idOf(address(token), 0);
        aaveToken = idOf(address(token), 1);
    }

    function fresh(uint256 seed) internal pure returns (address) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return address(uint160(0x100000 + seed));
    }

    function row(uint256 id, uint256 publicOut, address recipient, address relayer_, uint256 fee)
        internal
        pure
        returns (Row memory batchRow)
    {
        batchRow.id = id;
        batchRow.publicOut = publicOut;
        batchRow.recipient = recipient;
        batchRow.relayer = relayer_;
        batchRow.fee = fee;
    }

    function withdrawal(uint256 slotIndex) internal view returns (Row memory) {
        return row(eth, E / 10, fresh(slotIndex), relayer, E / 1000);
    }

    function transfer() internal pure returns (Row memory) {
        return row(0, 0, address(0), address(0), 0);
    }

    function one(Row memory batchRow) internal pure returns (Row[] memory rows) {
        rows = new Row[](1);
        rows[0] = batchRow;
    }

    /// The batch values and side data of `rows` against the committed current root, bound to
    /// the batch tag.
    function build(Row[] memory rows)
        internal
        returns (uint256[76][] memory publicValues, SealPool.BatchSlot[] memory slots)
    {
        publicValues = new uint256[76][](rows.length);
        slots = new SealPool.BatchSlot[](rows.length);
        for (uint256 i; i < rows.length; ++i) {
            Row memory batchRow = rows[i];
            TransactPV.Ctx memory context = TransactPV.Ctx(
                batchRow.recipient,
                batchRow.relayer,
                batchRow.fee,
                TAG,
                keccak256(abi.encode("memo", i)),
                bytes32(i + 1),
                block.timestamp + 1 hours
            );
            publicValues[i] = TransactPV.encode(newStatement(batchRow.id, batchRow.publicOut), address(pool), context);
            slots[i] = SealPool.BatchSlot(
                context.recipient, context.relayer, context.fee, context.memoHash, context.hint, context.expiry
            );
        }
    }

    /// Recompute context limbs after changing the slot data.
    function rebind(uint256[76] memory values, SealPool.BatchSlot memory slot) internal view {
        uint256[8] memory binding = TransactPV.ctx(
            address(pool),
            TransactPV.Ctx(slot.recipient, slot.relayer, slot.fee, TAG, slot.memoHash, slot.hint, slot.expiry)
        );
        for (uint256 k; k < 8; ++k) {
            values[62 + k] = binding[k];
        }
    }

    /// Encode little-endian Montgomery rows and one representative padding row.
    /// The mock verifier uses the digest of the full 16-slot statement.
    function pack(uint256[76][] memory publicValues) internal pure returns (bytes memory packed, bytes memory proof) {
        uint256 count = publicValues.length;
        bytes memory full = new bytes(16 * 304);
        for (uint256 i; i < count; ++i) {
            for (uint256 j; j < 76; ++j) {
                uint256 montgomery = mulmod(publicValues[i][j], 33_554_430, 2_130_706_433);
                for (uint256 k; k < 4; ++k) {
                    full[i * 304 + 4 * j + k] = bytes32(montgomery)[31 - k];
                }
            }
        }
        // Distinguish replication of this row from implicit zero padding.
        for (uint256 i = count; i < 16; ++i) {
            full[i * 304] = 0x01;
        }
        proof = abi.encodePacked(keccak256(full));
        packed = full;
        uint256 packedLength = (count == 16 ? count : count + 1) * 304;
        assembly ("memory-safe") { mstore(packed, packedLength) }
    }

    function settle(
        uint256[76][] memory publicValues,
        SealPool.BatchSlot[] memory slots
    ) internal returns (uint256 gasUsed) {
        (bytes memory packed, bytes memory proof) = pack(publicValues);
        uint256 gasBefore = gasleft();
        settlement.settle(pool, proof, packed, slots);
        gasUsed = gasBefore - gasleft();
    }

    function expectRevert(
        uint256[76][] memory publicValues,
        SealPool.BatchSlot[] memory slots,
        bytes memory expectedError
    ) internal {
        (bytes memory packed, bytes memory proof) = pack(publicValues);
        vm.expectRevert(expectedError);
        settlement.settle(pool, proof, packed, slots);
    }

    /// Independent of TransactPV.encode: recompute SPEC §2.2 on the exact side data the pool receives.
    function checkBinding(uint256[76] memory values, SealPool.BatchSlot memory slot) private view {
        uint256 scope = uint256(keccak256(abi.encode(SCOPE_TAG, block.chainid, address(pool))));
        uint256 contextHash = uint256(
            keccak256(
                abi.encode(
                    CONTEXT_TAG,
                    block.chainid,
                    address(pool),
                    slot.recipient,
                    slot.relayer,
                    slot.fee,
                    TAG,
                    slot.memoHash,
                    slot.hint,
                    slot.expiry
                )
            )
        );
        for (uint256 k; k < 8; ++k) {
            assertEq(values[62 + k], contextHash % 2 ** 30, "payment context");
            contextHash >>= 30;
            if (k < 5) {
                assertEq(values[70 + k], scope % 2 ** 30, "pool scope");
                scope >>= 30;
            }
        }
    }

    function test_every_count_settles_and_a_replay_is_skipped() public {
        for (uint256 n = 1; n <= 16; ++n) {
            Row[] memory rows = new Row[](n);
            for (uint256 i; i < n; ++i) {
                rows[i] = withdrawal(100 * n + i);
            }
            (uint256[76][] memory publicValues, SealPool.BatchSlot[] memory slots) = build(rows);
            (bytes memory packed, bytes memory proof) = pack(publicValues);
            bytes32 statement = abi.decode(proof, (bytes32));
            uint256 fees = relayer.balance;
            uint256 assets = address(pool).balance;
            uint256 shares = pool.totalShares(eth);
            uint256 leaves = pool.nextIndex();
            for (uint256 i; i < n; ++i) {
                checkBinding(publicValues[i], slots[i]);
                assertFalse(pool.nullifierSpent(nullifierAt(publicValues[i], 0)));
                assertFalse(pool.nullifierSpent(nullifierAt(publicValues[i], 1)));
            }
            // Both paths must pass exactly the active rows in order, excluding the padding suffix.
            vm.expectCall(address(pool), abi.encodeCall(SealPool.settleVerified, (statement, publicValues, slots)), 2);
            vm.expectEmit(true, false, false, true, address(pool));
            emit SealPool.BatchSubmitted(statement, n, 0);
            settlement.settle(pool, proof, packed, slots);
            assertEq(relayer.balance - fees, n * E / 1000, "one fee per settled slot");
            assertEq(assets - address(pool).balance, n * E / 10, "gross payout");
            assertEq(shares - pool.totalShares(eth), n * E / 10, "idle shares burned");
            assertEq(pool.nextIndex(), leaves + 3 * n, "three outputs per settled row");
            for (uint256 i; i < n; ++i) {
                assertEq(slots[i].recipient.balance, E / 10 - E / 1000, "net payout");
                assertTrue(pool.nullifierSpent(nullifierAt(publicValues[i], 0)));
                assertTrue(pool.nullifierSpent(nullifierAt(publicValues[i], 1)));
            }

            settlement.certify(proof, statement);
            uint256 spent = pool.SKIP_SPENT();
            for (uint256 i; i < n; ++i) {
                vm.expectEmit(true, false, false, true, address(pool));
                emit SealPool.BatchSlotSkipped(i, spent);
            }
            vm.expectEmit(true, false, false, true, address(pool));
            emit SealPool.BatchSubmitted(statement, 0, n);
            settlement.settle(pool, "", packed, slots);
            assertEq(relayer.balance - fees, n * E / 1000, "no fee for a replay");
            assertEq(assets - address(pool).balance, n * E / 10, "no second payout");
            assertEq(shares - pool.totalShares(eth), n * E / 10, "no second burn");
            assertEq(pool.nextIndex(), leaves + 3 * n, "nothing appended on replay");
        }
    }

    function test_certified_digest_settles_with_an_empty_proof() public {
        Row[] memory rows = new Row[](3);
        for (uint256 i; i < 3; ++i) {
            rows[i] = withdrawal(i);
        }
        (uint256[76][] memory publicValues, SealPool.BatchSlot[] memory slots) = build(rows);
        (bytes memory packed, bytes memory proof) = pack(publicValues);
        vm.expectRevert(BatchSettlement.InvalidProof.selector);
        settlement.settle(pool, "", packed, slots);
        settlement.certify(proof, abi.decode(proof, (bytes32)));
        assertTrue(settlement.certified(abi.decode(proof, (bytes32))));
        slots[2].fee++;
        vm.expectRevert(abi.encodeWithSelector(SealPool.BatchContextMismatch.selector, 2));
        settlement.settle(pool, "", packed, slots);
        assertEq(fresh(0).balance, 0, "atomic");
        slots[2].fee--;
        settlement.settle(pool, "", packed, slots);
        assertEq(fresh(2).balance, E / 10 - E / 1000);
    }

    function test_rejects_bad_counts_padding_and_callers() public {
        Row[] memory rows = new Row[](2);
        rows[0] = withdrawal(0);
        rows[1] = withdrawal(1);
        (uint256[76][] memory publicValues, SealPool.BatchSlot[] memory slots) = build(rows);
        (bytes memory packed, bytes memory proof) = pack(publicValues);
        packed[2 * 304 + 62 * 4] = 0x01;
        vm.expectRevert(BatchSettlement.InvalidBatch.selector);
        settlement.settle(pool, proof, packed, slots);
        packed[2 * 304 + 62 * 4] = 0x00;
        vm.expectRevert(BatchSettlement.InvalidBatch.selector);
        settlement.settle(pool, proof, packed, new SealPool.BatchSlot[](0));
        vm.expectRevert(BatchSettlement.InvalidBatch.selector);
        settlement.settle(pool, proof, packed, new SealPool.BatchSlot[](17));
        vm.expectRevert(BatchSettlement.InvalidBatch.selector);
        settlement.settle(pool, proof, packed, new SealPool.BatchSlot[](1));
        vm.expectRevert(SealPool.InvalidProof.selector);
        pool.settleVerified(abi.decode(proof, (bytes32)), publicValues, slots);
        vm.prank(address(settlement));
        vm.expectRevert(SealPool.InvalidProof.selector);
        pool.settleVerified(abi.decode(proof, (bytes32)), new uint256[76][](1), slots);
        vm.expectRevert(BatchSettlement.InvalidProof.selector);
        new BatchSettlement(IRootVerifier(address(0xbeef)));
    }

    /// Compare every possible pattern of eight deadlines, including none and all expired.
    function test_expired_rows_leave_survivors_unchanged() public {
        for (uint256 mask; mask < 256; ++mask) {
            uint256 snap = vm.snapshotState();
            this.compareExpiry(mask); // Give each pair of batches its own memory.
            assertTrue(vm.revertToStateAndDelete(snap));
        }
    }

    /// Compare the two loops from BatchPayout.replay_inTime on the same initial state.
    /// The digest verifier binds each list separately. The real proof tests live in SealPoolBatch.
    function compareExpiry(uint256 expired) external {
        Row[] memory rows = new Row[](8);
        uint256 live;
        for (uint256 i; i < rows.length; ++i) {
            rows[i] = withdrawal(i);
            if ((expired >> i) & 1 == 0) ++live;
        }
        (uint256[76][] memory publicValues, SealPool.BatchSlot[] memory slots) = build(rows);
        uint256[76][] memory kept = new uint256[76][](live);
        SealPool.BatchSlot[] memory sides = new SealPool.BatchSlot[](live);
        uint256 next;
        for (uint256 i; i < rows.length; ++i) {
            if ((expired >> i) & 1 != 0) {
                --slots[i].expiry;
                rebind(publicValues[i], slots[i]);
            } else {
                kept[next] = publicValues[i];
                sides[next++] = slots[i];
            }
        }
        // Every live deadline equals the inclusion timestamp. The other rows are one second late.
        vm.warp(block.timestamp + 1 hours);
        uint256 beforeFees = relayer.balance;
        uint256 beforeShares = pool.totalShares(eth);
        uint256 beforeLeaves = pool.nextIndex();
        uint256 snap = vm.snapshotState();
        // No empty call when all rows expire. The reference state is the initial one.
        if (live != 0) settle(kept, sides);
        bytes32 root = pool.currentRoot();
        uint256 balance = address(pool).balance;
        assertTrue(vm.revertToStateAndDelete(snap));

        settle(publicValues, slots);
        assertEq(pool.currentRoot(), root, "same commitments in order");
        assertEq(address(pool).balance, balance, "same asset debit");
        assertEq(pool.nextIndex(), beforeLeaves + 3 * live);
        assertEq(pool.totalShares(eth), beforeShares - live * E / 10);
        assertEq(relayer.balance, beforeFees + live * E / 1000);
        for (uint256 i; i < rows.length; ++i) {
            bool paid = (expired >> i) & 1 == 0;
            assertEq(fresh(i).balance, paid ? E / 10 - E / 1000 : 0);
            assertEq(pool.nullifierSpent(nullifierAt(publicValues[i], 0)), paid);
            assertEq(pool.nullifierSpent(nullifierAt(publicValues[i], 1)), paid);
        }
    }

    /// Each reason a row is skipped, through the route: the other row settles and only its
    /// relayer is paid.
    function test_each_skip_reason() public {
        Row[] memory rows = new Row[](7);
        for (uint256 i; i < 5; ++i) {
            rows[i] = withdrawal(i);
        }
        rows[5] = row(aaveToken, AAVE_SHARES, fresh(5), fresh(50), 1e15);
        rows[6] = row(eth, E / 10, fresh(6), fresh(60), E / 1000);
        (uint256[76][] memory publicValues, SealPool.BatchSlot[] memory slots) = build(rows);
        // 0: a root this pool never committed (another tree's, or padding's).
        publicValues[0][0] ^= 1;
        // 1: expired.
        slots[1].expiry = block.timestamp - 1;
        rebind(publicValues[1], slots[1]);
        // 2: one of its nullifiers spent directly first.
        TransactPV.Ctx memory direct = spendContext(bob, relayer, 0);
        TransactPV.Statement memory spend = newStatement(eth, E / 100);
        spend.nullifiers[1] = nullifierAt(publicValues[2], 1);
        send(TransactPV.encode(spend, address(pool), direct), direct);
        // 3 settles; 4 spends 3's second nullifier again: spent by an earlier row of the batch.
        for (uint256 k; k < 8; ++k) {
            publicValues[4][8 + k] = publicValues[3][16 + k];
        }
        // 5: Aave cannot pay.
        aave.setPaused(true);
        // 6: a refund against a root younger than REFUND_DELAY.
        publicValues[6][75] = 1;
        uint256[7] memory reasons = [
            pool.SKIP_UNKNOWN_ROOT(),
            pool.SKIP_EXPIRED(),
            pool.SKIP_SPENT(),
            0,
            pool.SKIP_SPENT(),
            pool.SKIP_AAVE(),
            pool.SKIP_REFUND_EARLY()
        ];
        uint256 fees = relayer.balance;
        (bytes memory packed, bytes memory proof) = pack(publicValues);
        for (uint256 i; i < 7; ++i) {
            if (reasons[i] == 0) continue;
            vm.expectEmit(true, false, false, true, address(pool));
            emit SealPool.BatchSlotSkipped(i, reasons[i]);
        }
        vm.expectEmit(true, false, false, true, address(pool));
        emit SealPool.BatchSubmitted(abi.decode(proof, (bytes32)), 1, 6);
        settlement.settle(pool, proof, packed, slots);
        assertEq(relayer.balance - fees, E / 1000, "only the settled slot's fee");
        assertEq(token.balanceOf(fresh(50)), 0, "no fee for the Aave skip");
        assertEq(fresh(60).balance, 0, "no fee for the early refund");
        assertEq(fresh(3).balance, E / 10 - E / 1000);
        for (uint256 i; i < 7; ++i) {
            if (i != 3) assertEq(fresh(i).balance, 0, "skipped slot paid nothing");
        }
        assertFalse(pool.nullifierSpent(nullifierAt(publicValues[4], 1)), "a skipped row records nothing");
        assertFalse(pool.nullifierSpent(nullifierAt(publicValues[2], 0)), "a skipped row records nothing");
    }

    /// A skipped Aave withdrawal settles in a later batch once Aave pays again.
    function test_aave_skip_settles_later() public {
        uint256 assets = pool.previewRedeem(aaveToken, AAVE_SHARES);
        (uint256[76][] memory publicValues, SealPool.BatchSlot[] memory slots) =
            build(one(row(aaveToken, AAVE_SHARES, fresh(1), fresh(2), 1e15)));
        aave.setPaused(true);
        settle(publicValues, slots);
        assertEq(token.balanceOf(fresh(1)), 0);
        aave.setPaused(false);
        settle(publicValues, slots);
        assertEq(token.balanceOf(fresh(1)), assets - 1e15);
        assertEq(token.balanceOf(fresh(2)), 1e15);
    }

    /// A refund skipped for its young root settles under the same certified rows once the root is
    /// old enough, if that comes before the slot's expiry: a wallet keeps its notes until then.
    function test_early_refund_skip_settles_later() public {
        (uint256[76][] memory publicValues, SealPool.BatchSlot[] memory slots) = build(one(withdrawal(0)));
        uint256 eligible = vm.getBlockTimestamp() + pool.REFUND_DELAY();
        publicValues[0][75] = 1;
        slots[0].expiry = eligible + 1 hours;
        rebind(publicValues[0], slots[0]);
        vm.warp(eligible - 1);
        vm.expectEmit(true, false, false, true, address(pool));
        emit SealPool.BatchSlotSkipped(0, pool.SKIP_REFUND_EARLY());
        settle(publicValues, slots);
        assertEq(fresh(0).balance, 0);
        vm.warp(eligible);
        settle(publicValues, slots);
        assertEq(fresh(0).balance, E / 10 - E / 1000);
    }

    /// Aave pays both legs within their row. A failed second leg rolls back the first,
    /// without losing the unrelated idle payout or charging either fee twice.
    function test_aave_fee_failure_skips_only_its_row_and_retries() public {
        Row[] memory rows = new Row[](3);
        rows[0] = row(idleToken, 20, fresh(0), relayer, 2);
        rows[1] = row(aaveToken, AAVE_SHARES, fresh(1), fresh(2), 7);
        rows[2] = row(idleToken, 30, fresh(3), relayer, 5);
        (uint256[76][] memory publicValues, SealPool.BatchSlot[] memory slots) = build(rows);
        uint256 supply = pool.totalShares(aaveToken);
        uint256 balance = aToken.scaledBalanceOf(address(pool));
        uint256 idle = token.balanceOf(address(pool));
        uint256 leaves = pool.nextIndex();
        vm.mockCallRevert(
            address(aave), abi.encodeCall(IAaveV3.withdraw, (address(token), 7, fresh(2))), "unavailable"
        );
        vm.expectEmit(true, false, false, true, address(pool));
        emit SealPool.BatchSlotSkipped(1, pool.SKIP_AAVE());
        settle(publicValues, slots);
        assertEq(pool.nextIndex(), leaves + 6);
        assertFalse(pool.nullifierSpent(nullifierAt(publicValues[1], 0)));
        assertFalse(pool.nullifierSpent(nullifierAt(publicValues[1], 1)));
        assertEq(token.balanceOf(fresh(1)), 0);
        assertEq(token.balanceOf(fresh(2)), 0);
        assertEq(token.balanceOf(fresh(0)), 18);
        assertEq(token.balanceOf(fresh(3)), 25);
        assertEq(token.balanceOf(relayer), 7);
        assertEq(pool.totalShares(aaveToken), supply);
        assertEq(aToken.scaledBalanceOf(address(pool)), balance);
        assertEq(token.balanceOf(address(pool)), idle - 50);

        vm.clearMockedCalls();
        uint256 paid = pool.previewPayout(aaveToken, AAVE_SHARES, fresh(1), fresh(2), 7);
        settle(publicValues, slots);
        settle(publicValues, slots);
        assertEq(pool.nextIndex(), leaves + 9);
        assertTrue(pool.nullifierSpent(nullifierAt(publicValues[1], 0)));
        assertTrue(pool.nullifierSpent(nullifierAt(publicValues[1], 1)));
        assertEq(token.balanceOf(fresh(1)), paid - 7);
        assertEq(token.balanceOf(fresh(2)), 7);
        assertEq(token.balanceOf(relayer), 7);
        assertEq(pool.totalShares(aaveToken), supply - AAVE_SHARES);
        assertEq(aToken.scaledBalanceOf(address(pool)), balance - paid);
        assertEq(token.balanceOf(address(pool)), idle - 50);
    }

    function test_aave_inexact_recipient_and_pool_payee_skip_both_rows() public {
        Row[] memory rows = new Row[](2);
        rows[0] = row(aaveToken, AAVE_SHARES, fresh(1), relayer, 8);
        rows[1] = row(aaveToken, AAVE_SHARES, address(pool), relayer, 1);
        (uint256[76][] memory publicValues, SealPool.BatchSlot[] memory slots) = build(rows);
        uint256 supply = pool.totalShares(aaveToken);
        uint256 leaves = pool.nextIndex();
        uint256 quote = pool.previewRedeem(aaveToken, AAVE_SHARES);
        vm.mockCall(
            address(aave), abi.encodeCall(IAaveV3.withdraw, (address(token), quote - 8, fresh(1))),
            abi.encode(quote - 8)
        );
        for (uint256 i; i < 2; ++i) {
            vm.expectEmit(true, false, false, true, address(pool));
            emit SealPool.BatchSlotSkipped(i, pool.SKIP_AAVE());
        }
        settle(publicValues, slots);
        assertEq(pool.nextIndex(), leaves);
        assertEq(pool.totalShares(aaveToken), supply);
        assertEq(token.balanceOf(relayer), 0);
        assertEq(token.balanceOf(fresh(1)), 0);
        for (uint256 i; i < 2; ++i) {
            assertFalse(pool.nullifierSpent(nullifierAt(publicValues[i], 0)));
            assertFalse(pool.nullifierSpent(nullifierAt(publicValues[i], 1)));
        }
    }

    function test_two_aave_payouts_do_not_use_the_idle_fee_bucket() public {
        Row[] memory rows = new Row[](2);
        rows[0] = row(aaveToken, 10e6, fresh(1), relayer, 1);
        rows[1] = row(aaveToken, 11e6, fresh(2), relayer, 2);
        (uint256[76][] memory publicValues, SealPool.BatchSlot[] memory slots) = build(rows);
        uint256 idle = token.balanceOf(address(pool));
        uint256 scaled = aToken.scaledBalanceOf(address(pool));
        vm.expectCall(address(aave), abi.encodeCall(IAaveV3.withdraw, (address(token), 1, relayer)), 1);
        vm.expectCall(address(aave), abi.encodeCall(IAaveV3.withdraw, (address(token), 2, relayer)), 1);
        uint256 initial = pool.totalShares(aaveToken);
        aave.observeSupply(aaveToken);
        settle(publicValues, slots);
        assertEq(aave.supplyAtWithdrawal(0), initial - 10e6);
        assertEq(aave.supplyAtWithdrawal(1), initial - 10e6);
        assertEq(aave.supplyAtWithdrawal(2), initial - 21e6);
        assertEq(aave.supplyAtWithdrawal(3), initial - 21e6);
        assertEq(token.balanceOf(fresh(1)), 9);
        assertEq(token.balanceOf(fresh(2)), 9);
        assertEq(token.balanceOf(relayer), 3);
        assertEq(token.balanceOf(address(pool)), idle);
        assertEq(aToken.scaledBalanceOf(address(pool)), scaled - 21);
    }

    function test_aave_ETH_unwraps_and_pays_both_legs_in_the_batch() public {
        list(pool, address(0), 1);
        vm.prank(alice);
        (, uint256 shares) = pool.deposit{ value: E }(address(0), E, digest(nonce++), 1, bytes32(0));
        uint256 aaveEth = idOf(address(0), 1);
        (uint256[76][] memory publicValues, SealPool.BatchSlot[] memory slots) =
            build(one(row(aaveEth, shares, fresh(1), fresh(2), E / 100)));
        uint256 idle = address(pool).balance;
        assertEq(pool.totalShares(aaveEth), shares);
        aave.observeSupply(aaveEth);
        settle(publicValues, slots);
        assertEq(aave.supplyAtWithdrawal(0), 0);
        assertEq(fresh(1).balance, E - E / 100);
        assertEq(fresh(2).balance, E / 100);
        assertEq(address(pool).balance, idle);
        assertEq(weth.balanceOf(address(pool)), 0);
        assertEq(pool.totalShares(aaveEth), 0);
    }

    /// Reverts are functions of the calldata alone: a row that breaks one reverts the batch even
    /// when it would be skipped.
    function test_static_reverts() public {
        // A direct proof's context (actionHash 0) is not a batch slot's.
        Row memory batchRow = withdrawal(0);
        (uint256[76][] memory publicValues, SealPool.BatchSlot[] memory slots) = build(one(batchRow));
        TransactPV.Ctx memory c = spendContext(batchRow.recipient, batchRow.relayer, batchRow.fee);
        publicValues[0] = TransactPV.encode(newStatement(batchRow.id, batchRow.publicOut), address(pool), c);
        slots[0] = SealPool.BatchSlot(c.recipient, c.relayer, c.fee, c.memoHash, c.hint, c.expiry);
        expectRevert(publicValues, slots, abi.encodeWithSelector(SealPool.BatchContextMismatch.selector, 0));

        (publicValues, slots) = build(one(withdrawal(0)));
        publicValues[0][0] ^= 1; // an unknown root as well: the revert comes first
        for (uint256 k; k < 8; ++k) {
            publicValues[0][16 + k] = publicValues[0][8 + k];
        }
        expectRevert(publicValues, slots, abi.encodeWithSelector(SealPool.BatchDuplicateNullifier.selector, 0));

        (publicValues, slots) = build(one(row(0, 0, address(0), relayer, 1)));
        expectRevert(publicValues, slots, abi.encodeWithSelector(SealPool.FeeTooHigh.selector));

        (publicValues, slots) = build(one(row(eth, E / 10, fresh(0), relayer, E / 10 + 1)));
        expectRevert(publicValues, slots, abi.encodeWithSelector(SealPool.FeeTooHigh.selector));

        (publicValues, slots) = build(one(row(eth, E / 10, fresh(0), address(0), 1)));
        expectRevert(publicValues, slots, abi.encodeWithSelector(SealPool.ZeroRecipient.selector));

        (publicValues, slots) = build(one(row(eth, E / 10, address(0), relayer, 1)));
        expectRevert(publicValues, slots, abi.encodeWithSelector(SealPool.ZeroRecipient.selector));

        (publicValues, slots) = build(one(row(aaveToken, AAVE_SHARES, address(0), relayer, 0)));
        expectRevert(publicValues, slots, abi.encodeWithSelector(SealPool.ZeroRecipient.selector));

        (publicValues, slots) = build(one(transfer()));
        publicValues[0][48] = 1; // a public asset without a public output
        expectRevert(publicValues, slots, abi.encodeWithSelector(SealPool.PublicAssetWithoutOutput.selector));

        (publicValues, slots) = build(one(row(idOf(address(token), 2), 1, fresh(0), relayer, 0)));
        expectRevert(publicValues, slots, abi.encodeWithSelector(SealPool.BadMode.selector));

        Row[] memory three = new Row[](3);
        for (uint256 i; i < 3; ++i) {
            three[i] = row(aaveToken, AAVE_SHARES, fresh(i), relayer, 0);
        }
        (publicValues, slots) = build(three);
        slots[2].expiry = 0; // expired, yet counted: the cap is static
        rebind(publicValues[2], slots[2]);
        expectRevert(publicValues, slots, abi.encodeWithSelector(SealPool.TooManyAavePayouts.selector));

        // All of an idle output as the fee needs no recipient (a relayed transfer).
        (publicValues, slots) = build(one(row(eth, E / 1000, address(0), relayer, E / 1000)));
        uint256 before = relayer.balance;
        settle(publicValues, slots);
        assertEq(relayer.balance - before, E / 1000);
    }

    /// Gas of `settle` (stand-in proof) for 16-slot mixes, and per slot against 16 transfers
    /// (SPEC §B.5).
    function test_gas_settle_mixes() public {
        string[5] memory names = [
            "16 transfers (publicOut 0)",
            "16 ETH withdrawals, fresh recipients, one relayer",
            "16 ETH withdrawals, fresh recipients, 16 relayers",
            "16 ERC-20 withdrawals, fresh recipients, 16 relayers",
            "2 Aave (mock) + 14 ETH withdrawals, 16 relayers"
        ];
        uint256 base;
        for (uint256 scenario; scenario < 5; ++scenario) {
            Row[] memory rows = new Row[](16);
            for (uint256 slotIndex; slotIndex < 16; ++slotIndex) {
                address payee = fresh(100 * scenario + slotIndex);
                address feeRecipient = scenario == 1 ? relayer : fresh(1000 + 100 * scenario + slotIndex);
                if (scenario == 0) rows[slotIndex] = transfer();
                else if (scenario <= 2) rows[slotIndex] = row(eth, E / 100, payee, feeRecipient, E / 1000);
                else if (scenario == 3) rows[slotIndex] = row(idleToken, 1e18, payee, feeRecipient, 1e15);
                else if (slotIndex < 2) rows[slotIndex] = row(aaveToken, AAVE_SHARES, payee, feeRecipient, 0);
                else rows[slotIndex] = row(eth, E / 100, payee, feeRecipient, E / 1000);
            }
            (uint256[76][] memory publicValues, SealPool.BatchSlot[] memory slots) = build(rows);
            uint256 gasUsed = settle(publicValues, slots);
            if (scenario == 0) base = gasUsed;
            console.log(names[scenario], gasUsed, (gasUsed - base) / 16);
        }
    }
}
