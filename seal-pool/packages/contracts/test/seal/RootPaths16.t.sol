// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { Test } from "forge-std/Test.sol";
import { RootVerifierTransact16P100 } from "../../src/contracts/seal/verifiers/RootVerifierTransact16P100.sol";
import { IRootVerifier } from "../../src/contracts/seal/verifiers/IRootVerifier.sol";
import { BatchSettlement } from "../../src/contracts/seal/settlement/BatchSettlement.sol";
import { CompactPaths } from "./CompactPaths.sol";
import { NUM_QUERIES, NUM_INPUT_SLOTS, NUM_FRI_ROUNDS } from "../../src/contracts/seal/verifiers/generated/RootTransact16P100Constants.sol";

contract RootPaths16Test is Test {
    RootVerifierTransact16P100 root;
    bytes prefix;
    bytes inputs;
    bytes fri;
    uint256[16] statement;

    function setUp() public {
        address table0 = deployCode("RootTransact16P100Data.sol:RootTransact16P100Data0");
        address table1 = deployCode("RootTransact16P100Data.sol:RootTransact16P100Data1");
        address table2 = deployCode("RootTransact16P100Data.sol:RootTransact16P100Data2");
        root = RootVerifierTransact16P100(
            deployCode(
                "RootVerifierTransact16P100.sol:RootVerifierTransact16P100", abi.encode(table0, table1, table2)
            )
        );
        prefix = vm.readFileBinary("test/fixtures/seal/batch/paths/root.prefix");
        inputs = vm.readFileBinary("test/fixtures/seal/batch/paths/root.inputs");
        fri = vm.readFileBinary("test/fixtures/seal/batch/paths/root.fri");
        // The verifier reads the digest as sixteen little-endian 16-bit limbs.
        bytes32 digest = vm.parseJsonBytes32(vm.readFile("test/fixtures/seal/batch/batch.json"), ".digest");
        for (uint256 i; i < 16; ++i) {
            statement[i] = uint8(digest[2 * i]) | (uint256(uint8(digest[2 * i + 1])) << 8);
        }
    }

    function test_both_authenticated_paths_required() public {
        assertFalse(root.verify(prefix, statement));
        root.authenticate(true, fri);
        assertFalse(root.verify(prefix, statement));
        root.authenticate(false, inputs);
        assertTrue(root.verify(prefix, statement));
        statement[0]++;
        vm.expectRevert();
        root.verify(prefix, statement);
    }

    function test_split_claims_match_the_inline_proof() public view {
        (bytes32 inputClaim, bytes memory inputSiblings) =
            this.splitOpening(inputs, 3 + NUM_QUERIES * (1 + NUM_INPUT_SLOTS));
        (bytes32 friClaim, bytes memory friSiblings) =
            this.splitOpening(fri, NUM_FRI_ROUNDS + NUM_QUERIES * (1 + NUM_FRI_ROUNDS));
        (bytes32 expectedInput, bytes32 expectedFri) = root.evaluate(6, prefix, statement);
        assertEq(inputClaim, expectedInput);
        assertEq(friClaim, expectedFri);
        assertTrue(root.verify(bytes.concat(prefix, inputSiblings, friSiblings), statement));
    }

    function splitOpening(bytes calldata opening, uint256 headWords)
        external
        pure
        returns (bytes32 claim, bytes memory siblings)
    {
        uint256 end = 32 * headWords;
        return (keccak256(opening[:end]), opening[end:]);
    }

    function test_compact_transport_authenticates_both_paths() public {
        BatchSettlement settlement = new BatchSettlement(IRootVerifier(address(root)));
        assertFalse(root.verify(prefix, statement));
        bytes memory packedFri = CompactPaths.compact(fri, true);
        bytes memory packedInputs = CompactPaths.compact(inputs, false);
        assertLt(packedFri.length + packedInputs.length, fri.length + inputs.length);
        settlement.authenticateCompact(true, packedFri);
        settlement.authenticateCompact(false, packedInputs);
        assertTrue(root.verify(prefix, statement));
        packedFri[packedFri.length - 1] ^= 0x01;
        vm.expectRevert();
        settlement.authenticateCompact(true, packedFri);
    }

    function test_rejects_different_sibling_index_leaf_and_length() public {
        bytes memory changedInputs = inputs;
        changedInputs[changedInputs.length - 1] ^= 0x01;
        vm.expectRevert();
        root.authenticate(false, changedInputs);
        changedInputs = inputs;
        changedInputs[127] ^= 0x01;
        vm.expectRevert();
        root.authenticate(false, changedInputs);
        bytes memory changedFri = fri;
        changedFri[32 * (8 + 20)] ^= 0x01;
        vm.expectRevert();
        root.authenticate(true, changedFri);
        vm.expectRevert();
        root.authenticate(true, bytes.concat(fri, bytes32(0)));
        vm.expectRevert();
        root.authenticate(true, inputs);
    }
}
