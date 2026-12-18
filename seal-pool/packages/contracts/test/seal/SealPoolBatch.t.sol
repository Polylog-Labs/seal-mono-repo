// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { Test, Vm, console, stdStorage, StdStorage } from "forge-std/Test.sol";
import { SealPool, IWETH } from "../../src/contracts/seal/pool/SealPool.sol";
import { IAaveV3 } from "../../src/contracts/seal/pool/IAaveV3.sol";
import { IConsolidateVerifier } from "../../src/contracts/seal/verifiers/IConsolidateVerifier.sol";
import { IRootVerifier } from "../../src/contracts/seal/verifiers/IRootVerifier.sol";
import { BatchSettlement } from "../../src/contracts/seal/settlement/BatchSettlement.sol";
import { MockTransactVerifier } from "./mocks/MockTransactVerifier.sol";
import { MockERC20 } from "./mocks/MockERC20.sol";
import { CompactPaths } from "./CompactPaths.sol";

/// Forge's `cool` cheatcode (not in this forge-std): marks an account and its storage cold.
interface VmCool {
    function cool(address target) external;
}

contract RejectingPayee {
    receive() external payable {
        revert();
    }
}

/// The batch route in forge with the real fixture (`seal-stark batch-fixture-transact --slots
/// 16`): 8 real batch slots and 8 padding slots under one 16-slot root proof, settled in four
/// transactions (`authenticateCompact` of the FRI and the input paths, `certify`, `settle`)
/// through BatchSettlement and the generated RootVerifierTransact16P100, on a pool at the
/// fixture's address. Deposits 0..2 form root A (slot 0), deposits 2..10 root B (slots 1..7).
contract SealPoolBatchTest is Test {
    using stdStorage for StdStorage;

    uint256 constant P = 2_130_706_433;
    uint256 constant CAP = 16_777_216;
    uint256 constant REAL = 8;
    SealPool pool;
    BatchSettlement settlement;
    address root;
    MockERC20 token;
    string json;
    bytes32 digest;
    bytes prefix;
    bytes friPacket;
    bytes inputsPacket;
    /// The real rows and one padding row, as `settle` takes them.
    bytes packed;
    uint256[76][REAL] values;
    SealPool.BatchSlot[] slots;
    address submitter = makeAddr("submitter");

    function setUp() public {
        json = vm.readFile("test/fixtures/seal/batch/batch.json");
        digest = vm.parseJsonBytes32(json, ".digest");
        prefix = vm.readFileBinary("test/fixtures/seal/batch/paths/root.prefix");
        friPacket = CompactPaths.compact(vm.readFileBinary("test/fixtures/seal/batch/paths/root.fri"), true);
        inputsPacket =
            CompactPaths.compact(vm.readFileBinary("test/fixtures/seal/batch/paths/root.inputs"), false);
        root = deployCode(
            "RootVerifierTransact16P100.sol:RootVerifierTransact16P100",
            abi.encode(
                deployCode("RootTransact16P100Data.sol:RootTransact16P100Data0"),
                deployCode("RootTransact16P100Data.sol:RootTransact16P100Data1"),
                deployCode("RootTransact16P100Data.sol:RootTransact16P100Data2")
            )
        );
        settlement = new BatchSettlement(IRootVerifier(root));
        address hasher = deployCode("Poseidon1KB16.sol:Poseidon1KB16");
        address poolAddress = vm.parseJsonAddress(json, ".pool");
        deployCodeTo(
            "SealPool.sol:SealPool",
            abi.encode(
                address(new MockTransactVerifier()),
                hasher,
                address(0),
                address(0),
                address(settlement),
                address(0),
                address(this)
            ),
            poolAddress
        );
        pool = SealPool(payable(poolAddress));
        address asset = vm.parseJsonAddress(json, ".token");
        deployCodeTo("MockERC20.sol:MockERC20", asset);
        token = MockERC20(asset);
        pool.registerPosition(address(0), 0);
        pool.registerPosition(asset, 0);
        token.mint(address(this), 1e30);
        token.approve(address(pool), type(uint256).max);
        vm.deal(address(this), 100 ether);
        assertEq(vm.parseJsonUint(json, ".real"), REAL);
        bytes memory wire = new bytes((REAL + 1) * 304);
        for (uint256 slotIndex = 0; slotIndex <= REAL; slotIndex++) {
            uint256[] memory row =
                vm.parseJsonUintArray(json, string.concat(".slotValues[", vm.toString(slotIndex), "]"));
            require(row.length == 76, "slot width");
            for (uint256 k = 0; k < 76; k++) {
                // Montgomery form, little-endian.
                uint256 montgomery = mulmod(row[k], 33_554_430, P);
                for (uint256 b; b < 4; ++b) {
                    wire[304 * slotIndex + 4 * k + b] = bytes32(montgomery)[31 - b];
                }
                if (slotIndex < REAL) values[slotIndex][k] = row[k];
            }
            if (slotIndex == REAL) break;
            string memory metadataPath = string.concat(".meta[", vm.toString(slotIndex), "]");
            slots.push(
                SealPool.BatchSlot(
                    vm.parseJsonAddress(json, string.concat(metadataPath, ".recipient")),
                    vm.parseJsonAddress(json, string.concat(metadataPath, ".relayer")),
                    vm.parseJsonUint(json, string.concat(metadataPath, ".fee")),
                    vm.parseJsonBytes32(json, string.concat(metadataPath, ".memoHash")),
                    vm.parseJsonBytes32(json, string.concat(metadataPath, ".hint")),
                    vm.parseJsonUint(json, string.concat(metadataPath, ".expiry"))
                )
            );
        }
        packed = wire;
    }

    function deposits(uint256 from, uint256 to) internal {
        for (uint256 i = from; i < to; i++) {
            string memory depositPath = string.concat(".deposits[", vm.toString(i), "]");
            address asset = vm.parseJsonAddress(json, string.concat(depositPath, ".token"));
            uint256 amount = vm.parseJsonUint(json, string.concat(depositPath, ".amount"));
            bytes32 precommitment = vm.parseJsonBytes32(json, string.concat(depositPath, ".pre"));
            (bytes32 commitment,) =
                pool.deposit{value: asset == address(0) ? amount : 0}(asset, amount, precommitment, 0, bytes32(0));
            assertEq(commitment, vm.parseJsonBytes32(json, string.concat(depositPath, ".commitment")), "commitment");
        }
    }

    /// Root A committed; with `both`, root B too (all 8 slots real), else slots 1..7 have an
    /// unknown root.
    function fund(bool both) internal {
        deposits(0, 2);
        assertEq(pool.commitRoot(), vm.parseJsonBytes32(json, ".rootA"), "root A");
        deposits(2, 10);
        bytes32 rootB = vm.parseJsonBytes32(json, ".rootB");
        if (both) assertEq(pool.commitRoot(), rootB, "root B");
        else assertEq(pool.currentRoot(), rootB, "root B");
    }

    function digestAt(uint256 slotIndex, uint256 offset) internal view returns (bytes32 digestWord) {
        uint256 word;
        for (uint256 k = 0; k < 8; k++) {
            word = (word << 32) | values[slotIndex][offset + k];
        }
        digestWord = bytes32(word);
    }

    function nullifierAt(uint256 slotIndex, uint256 i) internal view returns (bytes32) {
        return digestAt(slotIndex, 8 + 8 * i);
    }

    /// One transaction from `submitter` to `to`, cold as in its own transaction; reverts bubble
    /// up. Returns its gas: 21,000 plus the greater of calldata (4 per zero byte, 16 per other)
    /// with execution and the EIP-7623 floor (10 per token).
    function send(address to, bytes memory callData) internal returns (uint256 txGas) {
        VmCool(address(vm)).cool(address(pool));
        VmCool(address(vm)).cool(address(settlement));
        VmCool(address(vm)).cool(root);
        bool success;
        vm.prank(submitter);
        uint256 executionGas = gasleft();
        assembly {
            success := call(gas(), to, 0, add(callData, 32), mload(callData), 0, 0)
        }
        executionGas -= gasleft();
        if (!success) {
            assembly {
                returndatacopy(0, 0, returndatasize())
                revert(0, returndatasize())
            }
        }
        uint256 tokens;
        for (uint256 i = 0; i < callData.length; i++) {
            tokens += callData[i] == 0 ? 1 : 4;
        }
        uint256 standard = 4 * tokens + executionGas;
        txGas = 21_000 + (standard > 10 * tokens ? standard : 10 * tokens);
        assertLt(txGas, CAP, "transaction gas cap");
    }

    function settleCall(bytes memory proof) internal view returns (bytes memory) {
        return abi.encodeCall(BatchSettlement.settle, (pool, proof, packed, slots));
    }

    /// The first three transactions: both path sets, then the certificate; returns their gas.
    function certify() internal returns (uint256[3] memory proofGas) {
        proofGas[0] = send(address(settlement), abi.encodeCall(BatchSettlement.authenticateCompact, (true, friPacket)));
        proofGas[1] =
            send(address(settlement), abi.encodeCall(BatchSettlement.authenticateCompact, (false, inputsPacket)));
        proofGas[2] = send(address(settlement), abi.encodeCall(BatchSettlement.certify, (prefix, digest)));
        assertTrue(settlement.certified(digest));
    }

    /// The fourth: settlement against the certificate.
    function settle() internal returns (uint256) {
        return send(address(settlement), settleCall(""));
    }

    function test_fixture_matches_this_deployment() public view {
        assertEq(vm.parseJsonUint(json, ".chainId"), block.chainid);
        assertEq(vm.parseJsonUint(json, ".slots"), 16);
        bytes memory full = packed;
        bytes memory pad = new bytes(304);
        for (uint256 i; i < 304; ++i) {
            pad[i] = packed[REAL * 304 + i];
        }
        for (uint256 slotIndex = REAL + 1; slotIndex < 16; ++slotIndex) {
            full = bytes.concat(full, pad);
        }
        assertEq(keccak256(full), digest, "statement digest over the 16 rows");
        for (uint256 i = 48 * 4; i < 304; ++i) {
            assertEq(uint8(pad[i]), 0, "padding row: no asset, output, ctx, scope or refund");
        }
        for (uint256 slotIndex = 0; slotIndex < REAL; slotIndex++) {
            SealPool.BatchSlot memory slot = slots[slotIndex];
            uint256[8] memory binding = pool.transactCtx(
                slot.recipient, slot.relayer, slot.fee, pool.BATCH_TAG(), slot.memoHash, slot.hint, slot.expiry
            );
            for (uint256 k = 0; k < 8; k++) {
                assertEq(binding[k], values[slotIndex][62 + k], "ctx bound to the batch tag");
            }
        }
    }

    function test_four_transactions_settle_8_real_slots() public {
        fund(true);
        uint256 poolEth = address(pool).balance;
        uint256 leaves = pool.nextIndex();
        address relayerX = slots[0].relayer;
        address relayerY = slots[2].relayer;
        address relayerZ = slots[3].relayer;
        uint256[3] memory proofGas = certify();
        vm.expectEmit(true, false, false, true, address(pool));
        emit SealPool.BatchSubmitted(digest, 8, 0);
        uint256 settlementGas = settle();
        assertEq(slots[0].recipient.balance, 0.599 ether, "slot 0");
        assertEq(slots[1].recipient.balance, 0.299 ether, "slot 1");
        assertEq(slots[2].recipient.balance, 0.098 ether, "slot 2");
        assertEq(slots[3].recipient.balance, 0.199 ether, "slot 3");
        assertEq(token.balanceOf(slots[4].recipient), 399e6, "slot 4 token");
        assertEq(slots[7].recipient.balance, 0.099 ether, "slot 7");
        assertEq(relayerX.balance, 0.003 ether, "relayer X: slots 0+1, then 6");
        assertEq(token.balanceOf(relayerX), 1e6, "relayer X token fee");
        assertEq(relayerY.balance, 0.003 ether, "relayer Y: slots 2 and 7");
        assertEq(relayerZ.balance, 0.001 ether, "relayer Z: slot 3");
        assertEq(submitter.balance, 0, "the submitter is paid by no slot");
        assertEq(poolEth - address(pool).balance, 1.301 ether, "ETH out");
        assertEq(pool.nextIndex(), leaves + 24, "three leaves per slot");
        for (uint256 slotIndex = 0; slotIndex < REAL; slotIndex++) {
            assertTrue(
                pool.nullifierSpent(nullifierAt(slotIndex, 0)) && pool.nullifierSpent(nullifierAt(slotIndex, 1)),
                "spent"
            );
        }
        console.log("authenticateCompact(fri), authenticateCompact(inputs)", proofGas[0], proofGas[1]);
        console.log("certify, settle (8 real slots)", proofGas[2], settlementGas);
        console.log("four transactions", proofGas[0] + proofGas[1] + proofGas[2] + settlementGas);
    }

    /// A slot whose note was spent (directly, say) before settlement is skipped; the other
    /// seven settle and its relayer is paid only for its settled slot.
    function test_spent_slot_skipped_others_settle() public {
        fund(true);
        stdstore.target(address(pool)).sig("nullifierSpent(bytes32)").with_key(nullifierAt(2, 0)).checked_write(true);
        address relayerY = slots[2].relayer;
        uint256 spent = pool.SKIP_SPENT();
        certify();
        vm.expectEmit(true, false, false, true, address(pool));
        emit SealPool.BatchSlotSkipped(2, spent);
        vm.expectEmit(true, false, false, true, address(pool));
        emit SealPool.BatchSubmitted(digest, 7, 1);
        settle();
        assertEq(slots[2].recipient.balance, 0, "spent slot not paid");
        assertFalse(pool.nullifierSpent(nullifierAt(2, 1)), "its other nullifier not recorded");
        assertEq(relayerY.balance, 0.001 ether, "relayer Y: slot 7 only");
        assertEq(slots[3].recipient.balance, 0.199 ether, "next slot paid");
        assertEq(slots[7].recipient.balance, 0.099 ether, "last slot paid");
    }

    function test_unknown_roots_skipped() public {
        fund(false);
        uint256 unknown = pool.SKIP_UNKNOWN_ROOT();
        certify();
        for (uint256 slotIndex = 1; slotIndex < REAL; slotIndex++) {
            vm.expectEmit(true, false, false, true, address(pool));
            emit SealPool.BatchSlotSkipped(slotIndex, unknown);
        }
        vm.expectEmit(true, false, false, true, address(pool));
        emit SealPool.BatchSubmitted(digest, 1, 7);
        settle();
        assertEq(slots[0].recipient.balance, 0.599 ether);
        assertEq(slots[0].relayer.balance, 0.001 ether, "relayer X: slot 0 only");
        assertEq(slots[1].recipient.balance, 0);
        assertFalse(pool.nullifierSpent(nullifierAt(1, 0)));
    }

    /// The certificate authenticates the rows. Only settlement spends their nullifiers.
    function test_skipped_rows_can_settle_under_the_same_certificate() public {
        deposits(0, 10);
        uint256 leaves = pool.nextIndex();
        certify();
        vm.expectEmit(true, false, false, true, address(pool));
        emit SealPool.BatchSubmitted(digest, 0, REAL);
        settle();
        assertEq(pool.nextIndex(), leaves);
        assertFalse(pool.nullifierSpent(nullifierAt(1, 0)));
        assertEq(slots[1].recipient.balance, 0);

        // Only root B becomes known. Slot 0 still names root A.
        assertEq(pool.commitRoot(), vm.parseJsonBytes32(json, ".rootB"));
        vm.expectEmit(true, false, false, true, address(pool));
        emit SealPool.BatchSubmitted(digest, REAL - 1, 1);
        settle();
        assertEq(pool.nextIndex(), leaves + 3 * (REAL - 1));
        assertFalse(pool.nullifierSpent(nullifierAt(0, 0)));
        assertEq(slots[0].recipient.balance, 0);
        assertTrue(pool.nullifierSpent(nullifierAt(1, 0)));
        assertTrue(pool.nullifierSpent(nullifierAt(1, 1)));
        assertEq(slots[1].recipient.balance, 0.299 ether);

        vm.expectEmit(true, false, false, true, address(pool));
        emit SealPool.BatchSubmitted(digest, 0, REAL);
        settle();
        assertEq(pool.nextIndex(), leaves + 3 * (REAL - 1));
        assertEq(slots[1].recipient.balance, 0.299 ether);
    }

    function test_expired_slots_skipped() public {
        fund(true);
        vm.warp(slots[0].expiry + 1);
        certify();
        vm.expectEmit(true, false, false, true, address(pool));
        emit SealPool.BatchSubmitted(digest, 0, 8);
        settle();
        assertEq(slots[0].recipient.balance, 0);
        assertEq(slots[0].relayer.balance, 0);
    }

    function test_replayed_settlement_pays_nothing() public {
        fund(true);
        certify();
        settle();
        uint256 before = address(pool).balance;
        uint256 leaves = pool.nextIndex();
        uint256 spent = pool.SKIP_SPENT();
        for (uint256 slotIndex = 0; slotIndex < REAL; slotIndex++) {
            vm.expectEmit(true, false, false, true, address(pool));
            emit SealPool.BatchSlotSkipped(slotIndex, spent);
        }
        settle();
        assertEq(address(pool).balance, before, "no funds moved");
        assertEq(pool.nextIndex(), leaves, "no leaves");
    }

    function test_rejects_changed_side_data() public {
        fund(true);
        certify();
        slots[1].recipient = address(0xBEEF);
        vm.expectRevert(abi.encodeWithSelector(SealPool.BatchContextMismatch.selector, 1));
        send(address(settlement), settleCall(""));
        slots[1].recipient = vm.parseJsonAddress(json, ".meta[1].recipient");
        slots[2].fee += 1;
        vm.expectRevert(abi.encodeWithSelector(SealPool.BatchContextMismatch.selector, 2));
        send(address(settlement), settleCall(""));
        slots[2].fee -= 1;
        slots[5].hint = keccak256("changed hint");
        vm.expectRevert(abi.encodeWithSelector(SealPool.BatchContextMismatch.selector, 5));
        send(address(settlement), settleCall(""));
        slots[5].hint = vm.parseJsonBytes32(json, ".meta[5].hint");
        slots[7].expiry += 1;
        vm.expectRevert(abi.encodeWithSelector(SealPool.BatchContextMismatch.selector, 7));
        send(address(settlement), settleCall(""));
        slots[7].expiry -= 1;
        send(address(settlement), settleCall(""));
        assertEq(slots[7].recipient.balance, 0.099 ether);
    }

    function test_rejects_changed_slot_values_and_paths() public {
        fund(true);
        certify();
        // Another row set has another digest, which nothing certified.
        packed[5] = packed[5] ^ 0x01;
        vm.expectRevert(BatchSettlement.InvalidProof.selector);
        send(address(settlement), settleCall(""));
        // A changed path opening does not authenticate.
        friPacket[friPacket.length - 1] ^= 0x01;
        vm.expectRevert();
        send(address(settlement), abi.encodeCall(BatchSettlement.authenticateCompact, (true, friPacket)));
    }

    /// Make every nonzero ETH payment observable as a deferred credit.
    function rejectEth() internal {
        bytes memory reject = address(new RejectingPayee()).code;
        for (uint256 i; i < REAL; ++i) {
            if (slots[i].recipient != address(0)) vm.etch(slots[i].recipient, reject);
            if (slots[i].relayer != address(0)) vm.etch(slots[i].relayer, reject);
        }
    }

    /// Capture the actual input state before the call, then only observable events.
    /// This fixture has distinct nullifiers throughout, so a later row never needs
    /// to read a nullifier written by an earlier one.
    function traceBatch(string memory scenario) internal returns (uint256 payments) {
        console.log("batch-case", scenario, block.timestamp);
        for (uint256 i; i < REAL; ++i) {
            bool spent = pool.nullifierSpent(nullifierAt(i, 0)) || pool.nullifierSpent(nullifierAt(i, 1));
            console.log("batch-input", i, pool.rootTime(digestAt(i, 0)), spent ? 1 : 0);
        }
        uint256 beforeIndex = pool.nextIndex();
        uint256 summaries;
        vm.recordLogs();
        settle();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory entry = logs[i];
            if (entry.emitter == address(pool) && entry.topics[0] == SealPool.PayoutDeferred.selector) {
                console.log("batch-payment", 0, uint256(entry.topics[1]), abi.decode(entry.data, (uint256)));
            } else if (entry.emitter == address(token) && entry.topics[0] == MockERC20.Transfer.selector) {
                assertEq(address(uint160(uint256(entry.topics[1]))), address(pool));
                console.log(
                    "batch-payment",
                    uint256(uint160(address(token))),
                    uint256(entry.topics[2]),
                    abi.decode(entry.data, (uint256))
                );
            } else if (entry.emitter == address(pool) && entry.topics[0] == SealPool.BatchSlotSkipped.selector) {
                console.log("batch-skip", uint256(entry.topics[1]), abi.decode(entry.data, (uint256)));
                continue;
            } else if (entry.emitter == address(pool) && entry.topics[0] == SealPool.BatchSubmitted.selector) {
                assertEq(entry.topics[1], digest);
                (uint256 done, uint256 skipped) = abi.decode(entry.data, (uint256, uint256));
                assertEq(done + skipped, REAL);
                assertEq(pool.nextIndex() - beforeIndex, 3 * done);
                console.log("batch-total", done, skipped, pool.nextIndex() - beforeIndex);
                ++summaries;
                continue;
            } else {
                continue;
            }
            ++payments;
        }
        assertEq(summaries, 1);
    }

    /// `just test-batch-payouts` compares these traces to the Lean scheduler.
    function test_skipped_batch_payouts() public {
        fund(false);
        rejectEth();
        certify();
        uint256 snap = vm.snapshotState();
        assertEq(traceBatch("unknown"), 2, "only the first slot pays");
        assertTrue(vm.revertToStateAndDelete(snap));

        assertEq(pool.commitRoot(), vm.parseJsonBytes32(json, ".rootB"));
        stdstore.target(address(pool)).sig("nullifierSpent(bytes32)").with_key(nullifierAt(2, 0)).checked_write(true);
        vm.warp(slots[0].expiry);
        traceBatch("spent");
        assertEq(pool.pending(slots[2].relayer), 0.001 ether, "only slot 7 pays this relayer");

        // All rows have a spent nullifier. Expiry takes precedence on the replay.
        vm.warp(slots[0].expiry + 1);
        uint256 beforeIndex = pool.nextIndex();
        assertEq(traceBatch("expired"), 0);
        assertEq(pool.nextIndex(), beforeIndex);
    }

    function test_grouped_batch_payouts() public {
        fund(true);
        rejectEth();
        certify();
        assertEq(traceBatch("all"), 12, "six recipient payments and six fee runs");
        address relayerX = slots[0].relayer;
        assertEq(pool.pending(relayerX), 0.003 ether, "the first two and the fee-only ETH rows");
        assertEq(token.balanceOf(relayerX), 1e6, "independent token fee");
        vm.etch(relayerX, "");
        vm.prank(relayerX);
        pool.claim();
        assertEq(pool.pending(relayerX), 0);
        assertEq(relayerX.balance, 0.003 ether);
    }

    /// A rejected claim must not consume the grouped fee or the recipient's separate credit.
    function test_batch_credits_survive_failed_claim_and_replay() public {
        fund(true);
        address payee = slots[0].recipient;
        address operator = slots[0].relayer;
        bytes memory reject = address(new RejectingPayee()).code;
        vm.etch(payee, reject);
        vm.etch(operator, reject);
        certify();
        settle();
        uint256 backed = address(pool).balance;
        assertEq(pool.pending(operator), 0.003 ether);
        assertEq(pool.pending(payee), 0.599 ether);
        assertEq(token.balanceOf(operator), 1e6);

        vm.expectRevert(SealPool.TransferFailed.selector);
        vm.prank(operator);
        pool.claim();
        assertEq(address(pool).balance, backed);
        assertEq(pool.pending(operator), 0.003 ether);
        assertEq(pool.pending(payee), 0.599 ether);

        vm.etch(operator, "");
        vm.prank(operator);
        pool.claim();
        settle();
        assertEq(operator.balance, 0.003 ether);
        assertEq(pool.pending(operator), 0);
        assertEq(pool.pending(payee), 0.599 ether);
        assertEq(token.balanceOf(operator), 1e6);
        vm.expectRevert(SealPool.NothingToClaim.selector);
        vm.prank(operator);
        pool.claim();

        vm.etch(payee, "");
        vm.prank(payee);
        pool.claim();
        assertEq(payee.balance, 0.599 ether);
        assertEq(pool.pending(payee), 0);
        assertEq(address(pool).balance + payee.balance + operator.balance, backed);
    }

    function test_rejecting_payee_is_deferred() public {
        fund(true);
        vm.etch(slots[0].recipient, address(new RejectingPayee()).code);
        certify();
        settle();
        assertEq(pool.pending(slots[0].recipient), 0.599 ether, "credited for claim");
        assertEq(slots[1].recipient.balance, 0.299 ether);
    }

    function test_batches_disabled_without_settlement() public {
        address hasher = pool.hasher();
        MockTransactVerifier mockVerifier = new MockTransactVerifier();
        SealPool targetPool = new SealPool(
            mockVerifier,
            hasher,
            IAaveV3(address(0)),
            IWETH(address(0)),
            address(0),
            IConsolidateVerifier(address(0)),
            address(this)
        );
        vm.expectRevert(SealPool.InvalidProof.selector);
        targetPool.settleVerified(digest, new uint256[76][](1), slots);
        vm.expectRevert(SealPool.NoCode.selector);
        new SealPool(
            mockVerifier,
            hasher,
            IAaveV3(address(0)),
            IWETH(address(0)),
            address(0xbeef),
            IConsolidateVerifier(address(0)),
            address(this)
        );
    }
}
