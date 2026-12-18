// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { Test } from "forge-std/Test.sol";
import { BatchSettlement } from "../../src/contracts/seal/settlement/BatchSettlement.sol";
import { IRootVerifier } from "../../src/contracts/seal/verifiers/IRootVerifier.sol";
import { NUM_QUERIES } from "../../src/contracts/seal/verifiers/generated/RootTransact16P100Constants.sol";

contract OpeningReceiver {
    bytes32 public received;
    bool public kind;

    function authenticate(bool fri, bytes calldata opening) external {
        received = keccak256(opening);
        kind = fri;
    }
}

contract CompactOpeningTest is Test {
    OpeningReceiver receiver = new OpeningReceiver();
    BatchSettlement router =
        new BatchSettlement(IRootVerifier(address(receiver)));

    function testFuzz_expandCanonicalOpening(bool fri, uint24 bitmap, uint24 index, bytes32 leaf)
        public
    {
        uint256 columns = fri ? 8 : 24;
        uint24 mask = fri ? bitmap & 0xff : bitmap;
        bytes memory roots = new bytes(fri ? 256 : 96);
        bytes memory packet = abi.encodePacked(mask, roots);
        bytes memory expected = roots;
        // Each three-byte index expands into one ABI word.
        for (uint256 query; query < NUM_QUERIES; ++query) {
            packet = bytes.concat(packet, bytes3(index));
            expected = bytes.concat(expected, bytes32(uint256(index)));
        }
        bytes memory expandedColumn = new bytes(32 * NUM_QUERIES);
        for (uint256 query; query < NUM_QUERIES; ++query) {
            assembly ("memory-safe") {
                mstore(add(add(expandedColumn, 32), mul(query, 32)), leaf)
            }
        }
        for (uint256 column; column < columns; ++column) {
            packet = bytes.concat(packet, (uint256(mask) >> column) & 1 != 0 ? abi.encode(leaf) : expandedColumn);
            expected = bytes.concat(expected, expandedColumn);
        }
        router.authenticateCompact(fri, bytes.concat(packet, leaf));
        assertEq(receiver.received(), keccak256(bytes.concat(expected, leaf)));
        assertEq(receiver.kind(), fri);
    }

    function test_invalidMaskAndTruncatedOpening() public {
        vm.expectRevert();
        router.authenticateCompact(true, bytes.concat(hex"010000", new bytes(256 + 3 * NUM_QUERIES)));
        vm.expectRevert();
        router.authenticateCompact(
            false, bytes.concat(hex"ffffff", new bytes(96 + 3 * NUM_QUERIES + 24 * 32 - 1))
        );
    }
}
