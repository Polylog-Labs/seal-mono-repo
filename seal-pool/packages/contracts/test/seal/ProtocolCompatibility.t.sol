// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {Clones} from "@oz/proxy/Clones.sol";
import {CallAdapter} from "../../src/contracts/seal/adapters/CallAdapter.sol";
import {Intent, IntentAdapter} from "../../src/contracts/seal/adapters/IntentAdapter.sol";
import {SealPool, IWETH} from "../../src/contracts/seal/pool/SealPool.sol";
import {IAaveV3} from "../../src/contracts/seal/pool/IAaveV3.sol";
import {ITransactVerifier} from "../../src/contracts/seal/verifiers/ITransactVerifier.sol";
import {IConsolidateVerifier} from "../../src/contracts/seal/verifiers/IConsolidateVerifier.sol";
import {TransactPV} from "../../src/contracts/seal/verifiers/TransactPV.sol";
import {ConsolidatePV} from "../../src/contracts/seal/verifiers/ConsolidatePV.sol";
import {AdapterBase} from "./AdapterBase.sol";
import {SealPoolBase} from "./SealPoolBase.sol";

contract AdapterCompatibilityTest is AdapterBase {
    function returnFunds() external payable {
        (bool success,) = msg.sender.call{value: msg.value}("");
        require(success);
    }

    function test_executorMatchesStandardCloneAndProofBinding() public {
        CallAdapter adapter = new CallAdapter(pool);
        depositEth(alice, 1 ether);
        TransactPV.Statement memory statement = newStatement(0, 1 ether);
        address executor =
            Clones.predictDeterministicAddress(address(adapter), statement.nullifiers[0], address(adapter));
        assertEq(adapter.executor(statement.nullifiers[0]), executor);

        CallAdapter.Action memory action = CallAdapter.Action(
            address(this), 100_000, 0, 1 ether, 1 ether, digest(nonce++), 0, abi.encodeCall(this.returnFunds, ())
        );
        bytes32 payload = keccak256(abi.encode(action));
        bytes32 actionHash =
            keccak256(abi.encode(keccak256("pq3.call.v1"), block.chainid, address(adapter), address(pool), payload));
        assertEq(adapter.actionHash(action), actionHash);
        TransactPV.Ctx memory context = spendContext(executor, relayer, 0);
        context.actionHash = actionHash;
        bytes memory authorization = abi.encodeCall(
            pool.transactForAction,
            (
                hex"",
                encodeStatement(statement, context),
                relayer,
                0,
                actionHash,
                context.memoHash,
                context.hint,
                context.expiry
            )
        );
        adapter.execute(action, authorization);
        assertEq(executor.code, Clones.clone(address(adapter)).code);
    }

    function test_validateReportsFirstFailure() public {
        // The order has an unlisted buy position, a spent input and a rejecting verifier.
        Intent memory order = intentOf(terms(idle(address(token)), 1, idle(address(0xbeef)), 2, 1));
        TransactPV.Statement memory cancellation = newStatement(0, 0);
        cancellation.nullifiers[0] = nullifierAt(order.pv, 0);
        TransactPV.Ctx memory context = spendContext(recipient, relayer, 0);
        send(encodeStatement(cancellation, context), context);
        verifier.setAccept(false);

        order.terms.sellShares = 0;
        vm.expectRevert(IntentAdapter.ZeroSellShares.selector);
        intents.validate(order);
        order.terms.sellShares = 2;
        vm.expectRevert(IntentAdapter.SellMismatch.selector);
        intents.validate(order);
        order.terms.sellShares = 1;

        order.pv[TransactPV.CTX] ^= 1;
        order.pv[TransactPV.ROOT] ^= 1;
        vm.expectRevert(IntentAdapter.ContextMismatch.selector);
        intents.validate(order);
        order.pv[TransactPV.CTX] ^= 1;
        vm.expectRevert(IntentAdapter.UnknownRoot.selector);
        intents.validate(order);
        order.pv[TransactPV.ROOT] ^= 1;
        vm.expectRevert(IntentAdapter.NullifierSpent.selector);
        intents.validate(order);
        order.pv[TransactPV.NF] ^= 1;
        vm.expectRevert(IntentAdapter.BadBuyPosition.selector);
        intents.validate(order);
    }
}

/// Observe the pool through the same static calls used by production verifiers.
contract SettlementOrderTest is SealPoolBase, ITransactVerifier, IConsolidateVerifier {
    function setUp() public override {
        super.setUp();
        pool = new SealPool(this, hasher, IAaveV3(address(0)), IWETH(address(0)), address(this), this, manager);
    }

    function verify(bytes calldata, uint256[76] calldata values) external view returns (bool) {
        return
            !pool.nullifierSpent(TransactPV.nullifier(values, 0))
                && !pool.nullifierSpent(TransactPV.nullifier(values, 1));
    }

    function verify(bytes calldata, uint256[93] calldata values) external view returns (bool) {
        for (uint256 i; i < ConsolidatePV.N_IN; ++i) {
            if (!pool.nullifierSpent(ConsolidatePV.nullifier(values, i))) return false;
        }
        return true;
    }

    function test_onlyConsolidationMarksInputsBeforeVerification() public {
        TransactPV.Statement memory statement = newStatement(0, 0);
        TransactPV.Ctx memory context = spendContext(recipient, relayer, 0);
        send(encodeStatement(statement, context), context);
        assertTrue(pool.nullifierSpent(statement.nullifiers[0]));
        assertTrue(pool.nullifierSpent(statement.nullifiers[1]));

        uint256[93] memory values;
        uint256[8] memory root = TransactPV.digestLimbs(statement.root);
        uint256[8] memory binding = pool.consolidateCtx(relayer, 0, 0, context.expiry);
        uint256[5] memory scope = TransactPV.scope(address(pool));
        for (uint256 i; i < 8; ++i) {
            values[ConsolidatePV.ROOT + i] = root[i];
            values[ConsolidatePV.CTX + i] = binding[i];
            values[ConsolidatePV.NF + 8 * i + 7] = i + 1;
        }
        for (uint256 i; i < scope.length; ++i) {
            values[ConsolidatePV.SCOPE + i] = scope[i];
        }
        values[ConsolidatePV.CM_OUT] = 1;
        pool.consolidate(hex"", values, relayer, 0, 0, context.expiry);
        assertEq(pool.nextIndex(), 4);
    }

    function test_firstApplicableSkipReasonWins() public {
        TransactPV.Statement memory spent = newStatement(0, 0);
        TransactPV.Ctx memory context = spendContext(recipient, relayer, 0);
        send(encodeStatement(spent, context), context);
        spent.refund = true;
        TransactPV.Statement memory fresh = newStatement(0, 0);
        fresh.refund = true;

        uint256[76][] memory rows = new uint256[76][](4);
        SealPool.BatchSlot[] memory slots = new SealPool.BatchSlot[](4);
        context.actionHash = pool.BATCH_TAG();
        for (uint256 i; i < rows.length; ++i) {
            context.expiry = i < 2 ? 0 : block.timestamp;
            slots[i] = SealPool.BatchSlot(recipient, relayer, 0, context.memoHash, context.hint, context.expiry);
            rows[i] = encodeStatement(i == 3 ? fresh : spent, context);
        }
        rows[0][TransactPV.ROOT] ^= 1;

        uint256[4] memory reasons =
            [pool.SKIP_UNKNOWN_ROOT(), pool.SKIP_EXPIRED(), pool.SKIP_SPENT(), pool.SKIP_REFUND_EARLY()];
        for (uint256 i; i < reasons.length; ++i) {
            vm.expectEmit(address(pool));
            emit SealPool.BatchSlotSkipped(i, reasons[i]);
        }
        vm.expectEmit(address(pool));
        emit SealPool.BatchSubmitted(0, 0, 4);
        pool.settleVerified(0, rows, slots);
        assertEq(pool.nextIndex(), 3);
        assertFalse(pool.nullifierSpent(fresh.nullifiers[0]));
        assertFalse(pool.nullifierSpent(fresh.nullifiers[1]));
    }
}
