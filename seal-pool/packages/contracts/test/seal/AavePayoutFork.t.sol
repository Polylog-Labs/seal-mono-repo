// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { Test, console } from "forge-std/Test.sol";
import { IAaveV3 } from "../../src/contracts/seal/pool/IAaveV3.sol";
import { SealPool, IWETH } from "../../src/contracts/seal/pool/SealPool.sol";
import { IConsolidateVerifier } from "../../src/contracts/seal/verifiers/IConsolidateVerifier.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";
import { MockTransactVerifier } from "./mocks/MockTransactVerifier.sol";

interface ForkUsdc {
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function isBlacklisted(address account) external view returns (bool);
    function blacklister() external view returns (address);
    function blacklist(address account) external;
    function unBlacklist(address account) external;
}

interface ScaledUsdc {
    function scaledBalanceOf(address account) external view returns (uint256);
}

interface CoolAccounts {
    function cool(address account) external;
}

/// Local Ethereum fork only. Use the real reserve, USDC and SealPool. Isolate the payout
/// code by accepting direct statements and acting as the verified settlement caller.
/// Real proofs and the settlement entry point run separately in the release suites.
contract AavePayoutForkTest is Test {
    ForkUsdc internal constant USDC = ForkUsdc(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);
    IAaveV3 internal constant MARKET = IAaveV3(0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2);
    uint256 internal constant ID = uint256(uint160(address(USDC))) | (1 << 160);
    uint256 internal constant RAY = 1e27;
    bytes32 internal constant BATCH_TAG = "seal/batch";
    SealPool internal pool;
    ScaledUsdc internal receipt;
    address internal recipient = makeAddr("USDC recipient");
    address internal relay = makeAddr("USDC relay");
    uint256 internal supply;
    bytes32 internal root;

    function setUp() public {
        string memory rpc = vm.envOr("ETH_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        uint256 blockNumber = vm.envOr("FORK_BLOCK", uint256(0));
        if (blockNumber == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, blockNumber);
        assertEq(block.chainid, 1);
        pool = new SealPool(
            new MockTransactVerifier(), deployCode("Poseidon1KB16.sol:Poseidon1KB16"),
            MARKET, IWETH(address(0)), address(this), IConsolidateVerifier(address(0)), address(this)
        );
        pool.registerPosition(address(USDC), 1);
        deal(address(USDC), address(this), 10_000e6);
        USDC.approve(address(pool), 10_000e6);
        (, supply) = pool.deposit(address(USDC), 10_000e6, bytes32(uint256(1)), 1, bytes32(0));
        root = pool.commitRoot();
        receipt = ScaledUsdc(pool.aTokenOf(address(USDC)));
        assertEq(USDC.balanceOf(address(pool)), 0);
        assertGt(receipt.scaledBalanceOf(address(pool)), 0);
    }

    function restrict(address account, bool blocked) internal {
        // Only the fork's issuer state changes. The reserve and token code are unmodified.
        vm.prank(USDC.blacklister());
        if (blocked) USDC.blacklist(account);
        else USDC.unBlacklist(account);
        assertEq(USDC.isBlacklisted(account), blocked);
    }

    function payout(bool batch, uint256 fee) internal returns (uint256 gasUsed) {
        TransactPV.Statement memory statement;
        statement.root = root;
        statement.publicOut = supply / 3;
        statement.pubPositionId = ID;
        statement.nullifiers = [bytes32(uint256(2)), bytes32(uint256(3))];
        statement.commitments = [bytes32(uint256(4)), bytes32(uint256(5)), bytes32(uint256(6))];
        TransactPV.Ctx memory context = TransactPV.Ctx(
            recipient, relay, fee, batch ? BATCH_TAG : bytes32(0),
            bytes32(uint256(7)), bytes32(uint256(8)), block.timestamp + 1 hours
        );
        uint256[76][] memory rows = new uint256[76][](1);
        rows[0] = TransactPV.encode(statement, address(pool), context);
        SealPool.BatchSlot[] memory slots = new SealPool.BatchSlot[](1);
        slots[0] = SealPool.BatchSlot(
            context.recipient, context.relayer, context.fee, context.memoHash, context.hint, context.expiry
        );
        // Measure the same external calls and starting state on both revisions.
        CoolAccounts cold = CoolAccounts(address(vm));
        cold.cool(address(pool));
        cold.cool(address(USDC));
        cold.cool(address(receipt));
        cold.cool(address(MARKET));
        uint256 start = gasleft();
        if (batch) {
            pool.settleVerified(bytes32(uint256(9)), rows, slots);
        } else {
            pool.transact(
                hex"", rows[0], recipient, relay, fee, context.actionHash,
                context.memoHash, context.hint, context.expiry
            );
        }
        gasUsed = start - gasleft();
    }

    function checkPayout(bool batch, bool poolRestricted, uint256 fee) internal {
        if (poolRestricted) restrict(address(pool), true);
        uint256 scaled = receipt.scaledBalanceOf(address(pool));
        uint256 index = MARKET.getReserveNormalizedIncome(address(USDC));
        uint256 gross = pool.previewRedeem(ID, supply / 3);
        uint256 debits = (gross * RAY + index - 1) / index;
        uint256 feeUnits = (fee * RAY + index - 1) / index;
        uint256 net = (debits - feeUnits) * index / RAY;
        if (net > gross - fee) net = gross - fee;
        uint256 used = payout(batch, fee);
        console.log(batch ? "Batch pool execution" : "Direct pool execution", used);
        assertEq(USDC.balanceOf(recipient), net);
        assertEq(USDC.balanceOf(relay), fee);
        assertEq(USDC.balanceOf(address(pool)), 0);
        assertEq(pool.totalShares(ID), supply - supply / 3);
        assertEq(receipt.scaledBalanceOf(address(pool)), scaled - feeUnits - (net * RAY + index - 1) / index);
        assertGe(receipt.scaledBalanceOf(address(pool)), scaled - debits);
        assertEq(pool.nextIndex(), 4);
        assertTrue(pool.nullifierSpent(bytes32(uint256(2))));
        assertTrue(pool.nullifierSpent(bytes32(uint256(3))));
        if (batch) {
            payout(true, fee);
            assertEq(pool.nextIndex(), 4);
            assertEq(USDC.balanceOf(recipient), net);
            assertEq(USDC.balanceOf(relay), fee);
        }
    }

    function test_fork_standard_direct() public { checkPayout(false, false, 0); }
    function test_fork_standard_direct_fee() public { checkPayout(false, false, 1_000_003); }
    function test_fork_standard_batch() public { checkPayout(true, false, 0); }
    function test_fork_standard_batch_fee() public { checkPayout(true, false, 1_000_003); }

    function test_fork_restricted_pool_direct() public { checkPayout(false, true, 0); }
    function test_fork_restricted_pool_direct_fee() public { checkPayout(false, true, 1_000_003); }
    function test_fork_restricted_pool_batch() public { checkPayout(true, true, 0); }
    function test_fork_restricted_pool_batch_fee() public { checkPayout(true, true, 1_000_003); }

    function failedRow(address payee) internal {
        restrict(payee, true);
        uint256 scaled = receipt.scaledBalanceOf(address(pool));
        payout(true, 1_000_003);
        assertEq(pool.nextIndex(), 1);
        assertEq(pool.totalShares(ID), supply);
        assertFalse(pool.nullifierSpent(bytes32(uint256(2))));
        assertFalse(pool.nullifierSpent(bytes32(uint256(3))));
        assertEq(USDC.balanceOf(recipient), 0);
        assertEq(USDC.balanceOf(relay), 0);
        assertEq(receipt.scaledBalanceOf(address(pool)), scaled);
        restrict(payee, false);
        checkPayout(true, false, 1_000_003);
    }

    function test_fork_restricted_recipient_keeps_batch_note() public { failedRow(recipient); }
    function test_fork_restricted_relayer_keeps_batch_note() public { failedRow(relay); }
    function test_fork_restricted_reserve_keeps_batch_note() public { failedRow(address(receipt)); }
}
