// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { stdStorage, StdStorage } from "forge-std/Test.sol";
import { SealPool } from "../../src/contracts/seal/pool/SealPool.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";
import { SealPoolBase } from "./SealPoolBase.sol";

/// Compare the production insert and path-hasher loops with a bottom-up tree built
/// solely from deposit commitments and individual two-child Poseidon calls.
contract SealPoolFrontierTest is SealPoolBase {
    using stdStorage for StdStorage;

    function compress(bytes32 left, bytes32 right) private view returns (bytes32) {
        (bool success, bytes memory data) = hasher.staticcall(abi.encode(left, right));
        require(success && data.length == 32, "compress failed");
        return abi.decode(data, (bytes32));
    }

    function rebuild(bytes32[] memory leaves, uint256 count) private view returns (bytes32) {
        bytes32[] memory nodes = new bytes32[](count);
        for (uint256 i; i < count; ++i) nodes[i] = leaves[i];
        bytes32 zero;
        uint256 width = count;
        for (uint256 h; h < 32; ++h) {
            // A partial subtree may follow the last complete one. Only the latter
            // belongs in an occupied branch register (Frontier.Stores in Lean).
            uint256 complete = count >> h;
            if (complete & 1 == 1) assertEq(pool.branch(h), nodes[complete - 1]);
            for (uint256 i; i < width; i += 2) {
                bytes32 right = i + 1 < width ? nodes[i + 1] : zero;
                nodes[i / 2] = compress(nodes[i], right);
            }
            width = (width + 1) / 2;
            zero = compress(zero, zero);
        }
        return count == 0 ? zero : nodes[0];
    }

    function test_frontier_matches_full_tree_after_each_carry_and_repeated_leaf() public {
        bytes32[] memory leaves = new bytes32[](33);
        bytes32 previous = rebuild(leaves, 0);
        assertEq(pool.TREE_DEPTH(), 32);
        assertEq(pool.currentRoot(), previous);
        assertTrue(pool.knownRoot(previous));
        for (uint256 i; i < leaves.length; ++i) {
            // Two equal payments occupy two indices. Subsequent distinct inputs
            // exercise every carry length from zero to five.
            uint256 seed = i == 0 ? 1 : i;
            vm.prank(alice);
            (leaves[i],) = pool.deposit{ value: seed }(address(0), seed, digest(seed), 0, bytes32(0));
            assertEq(pool.nextIndex(), i + 1);
            if (i == 1) assertEq(leaves[0], leaves[1]);
            bytes32 expected = rebuild(leaves, i + 1);
            assertTrue(expected != previous);
            assertEq(pool.currentRoot(), expected);
            assertFalse(pool.knownRoot(expected));
            assertEq(pool.commitRoot(), expected);
            assertTrue(pool.knownRoot(expected));
            assertTrue(pool.knownRoot(previous));
            previous = expected;
        }
    }

    /// Seed just the frontier of a tree of repeated commitments. This is a synthetic
    /// Merkle state for boundary tests, with a single real deposit backing its shares.
    function seedRepeated(uint256 count) private returns (bytes32 leaf) {
        vm.prank(alice);
        (leaf,) = pool.deposit{ value: 1 }(address(0), 1, digest(1), 0, bytes32(0));
        stdstore.target(address(pool)).sig("nextIndex()").checked_write(count);
        bytes32 node = leaf;
        for (uint256 h; h < 32; ++h) {
            if ((count >> h) & 1 == 1) {
                stdstore.target(address(pool)).sig("branch(uint256)").with_key(h).checked_write(node);
            }
            node = compress(node, node);
        }
    }

    function test_carry_to_last_register() public {
        bytes32 repeated = seedRepeated((1 << 31) - 1);
        bytes32 zero;
        for (uint256 h; h < 31; ++h) {
            repeated = compress(repeated, repeated);
            zero = compress(zero, zero);
        }
        vm.prank(alice);
        pool.deposit{ value: 1 }(address(0), 1, digest(1), 0, bytes32(0));
        assertEq(pool.nextIndex(), 1 << 31);
        assertEq(pool.branch(31), repeated);
        assertEq(pool.currentRoot(), compress(repeated, zero));
    }

    function test_last_leaf_then_tree_full() public {
        uint256 cap = type(uint32).max;
        bytes32 repeated = seedRepeated(cap - 1);
        // One empty leaf remains at the far right even when nextIndex reaches the cap.
        bytes32 expected;
        for (uint256 h; h < 32; ++h) {
            expected = compress(repeated, expected);
            repeated = compress(repeated, repeated);
        }
        vm.prank(alice);
        pool.deposit{ value: 1 }(address(0), 1, digest(1), 0, bytes32(0));
        assertEq(pool.nextIndex(), cap);
        assertEq(pool.currentRoot(), expected);

        vm.expectRevert(SealPool.TreeFull.selector);
        vm.prank(alice);
        pool.deposit{ value: 1 }(address(0), 1, digest(1), 0, bytes32(0));
        assertEq(pool.nextIndex(), cap);
        assertEq(pool.currentRoot(), expected);
        assertEq(pool.totalShares(0), 2);
        assertEq(address(pool).balance, 2);
    }

    function test_third_output_overflow_rolls_back_earlier_writes() public {
        uint256 start = type(uint32).max - 2;
        seedRepeated(start);
        TransactPV.Statement memory statement = newStatement(0, 1);
        TransactPV.Ctx memory context = spendContext(recipient, relayer, 0);
        uint256[76] memory values = encodeStatement(statement, context);
        bytes32 first = pool.branch(0);
        bytes32 second = pool.branch(1);
        vm.expectRevert(SealPool.TreeFull.selector);
        send(values, context);
        assertEq(pool.nextIndex(), start);
        assertEq(pool.branch(0), first);
        assertEq(pool.branch(1), second);
        assertEq(pool.currentRoot(), statement.root);
        assertFalse(pool.nullifierSpent(statement.nullifiers[0]));
        assertFalse(pool.nullifierSpent(statement.nullifiers[1]));
        assertEq(pool.totalShares(0), 1);
        assertEq(address(pool).balance, 1);
        assertEq(recipient.balance, 0);
    }
}
