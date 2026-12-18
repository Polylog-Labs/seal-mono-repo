// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test, console } from "forge-std/Test.sol";
import { Poseidon1KB16 } from "../../src/contracts/seal/verifiers/Poseidon1KB16.sol";

/// Poseidon1KB16 against seal_core::hash (vectors from `seal-stark vectors`).
contract Poseidon1KB16Test is Test {
    address h;
    string json;

    function setUp() public {
        h = address(new Poseidon1KB16());
        json = vm.readFile("test/fixtures/seal/poseidon1.json");
    }

    function call(bytes memory input) internal view returns (bool success, bytes memory out) {
        (success, out) = h.staticcall(input);
    }

    function test_permutation_vectors() public view {
        for (uint256 k = 0; k < 4; k++) {
            string memory key = string.concat(".perms[", vm.toString(k), "]");
            uint256[] memory x = vm.parseJsonUintArray(json, string.concat(key, ".input"));
            uint256[] memory y = vm.parseJsonUintArray(json, string.concat(key, ".output"));
            (bool success, bytes memory out) = call(abi.encodePacked(x));
            assertTrue(success, "permute reverted");
            uint256[16] memory got = abi.decode(out, (uint256[16]));
            for (uint256 i = 0; i < 16; i++) {
                assertEq(got[i], y[i], "permutation lane");
            }
        }
    }

    function test_compress_vectors() public view {
        for (uint256 k = 0; k < 4; k++) {
            string memory key = string.concat(".compress[", vm.toString(k), "]");
            bytes32 l = vm.parseJsonBytes32(json, string.concat(key, ".l"));
            bytes32 r = vm.parseJsonBytes32(json, string.concat(key, ".r"));
            bytes32 e = vm.parseJsonBytes32(json, string.concat(key, ".h"));
            (bool success, bytes memory out) = call(abi.encode(l, r));
            assertTrue(success);
            assertEq(abi.decode(out, (bytes32)), e, "compress");
        }
    }

    // The same NOT4 digest and low-limb-first shares as note_and_pending_encodings
    // in scripts/hash-based/poseidon1_constructions.rs, derived with Grain constants.
    function test_mixed_note_compression() public view {
        bytes32 inner = 0x7e2a86444f2e625c5a079f1a17783a943576a7d923bc44821885bd820d9a2ca9;
        uint256[4] memory amounts = [uint256(0), 1, 0x0123456789abcdeffedcba9876543210, type(uint128).max];
        bytes32[4] memory expected = [
            bytes32(0x6611c6d3040cf72e275e61ee6a4c2a1118a303a366b8790e4cbfbeb54abaffb8),
            0x273fd99b0903d68246cb275b722b0647337b07ac049cfca659db9e8a15fa1ba7,
            0x6e1656423fdb2c28750bab626620d8363b1bd23d034b296b55de70616d5b3fcf,
            0x56f55cb60fa2ff804c2b50cd380e35957da018375b9ac9691d75bd7f5b4edcfb
        ];
        for (uint256 k; k < amounts.length; ++k) {
            uint256 limbs;
            for (uint256 i; i < 8; ++i) {
                limbs = (limbs << 32) | ((amounts[k] >> (16 * i)) & 0xffff);
            }
            (bool success, bytes memory out) = call(abi.encode(inner, limbs));
            assertTrue(success);
            assertEq(abi.decode(out, (bytes32)), expected[k], "mixed note");
        }
    }

    function test_zero_subtrees() public view {
        bytes32[] memory z = vm.parseJsonBytes32Array(json, ".zeros");
        assertEq(z.length, 33);
        for (uint256 i = 0; i < 32; i++) {
            (bool success, bytes memory out) = call(abi.encode(z[i], z[i]));
            assertTrue(success);
            assertEq(abi.decode(out, (bytes32)), z[i + 1], "zeros");
        }
    }

    function test_path_vector() public view {
        bytes32 leaf = vm.parseJsonBytes32(json, ".path.leaf");
        uint256 index = vm.parseJsonUint(json, ".path.index");
        bytes32[] memory s = vm.parseJsonBytes32Array(json, ".path.siblings");
        bytes32[] memory nodes = vm.parseJsonBytes32Array(json, ".path.nodes");
        bytes32[32] memory siblings;
        for (uint256 i = 0; i < 32; i++) {
            siblings[i] = s[i];
        }
        (bool success, bytes memory out) = call(abi.encodePacked(leaf, index, siblings));
        assertTrue(success, "path reverted");
        bytes32[32] memory got = abi.decode(out, (bytes32[32]));
        for (uint256 i = 0; i < 32; i++) {
            assertEq(got[i], nodes[i], "path node");
        }
    }

    function test_rejects_non_canonical_and_bad_lengths() public view {
        (bool success,) = call(abi.encode(bytes32(uint256(2130706433)), bytes32(0)));
        assertFalse(success, "limb = P accepted");
        (success,) = call(abi.encode(bytes32(uint256(2130706433) << 224), bytes32(0)));
        assertFalse(success, "top limb = P accepted");
        (success,) = call(new bytes(63));
        assertFalse(success);
        (success,) = call(new bytes(0));
        assertFalse(success);
    }

    function test_gas() public view {
        bytes memory input = abi.encode(bytes32(uint256(1)), bytes32(uint256(2)));
        uint256 gasBefore = gasleft();
        (bool success,) = h.staticcall(input);
        uint256 used = gasBefore - gasleft();
        assertTrue(success);
        console.log("compress (one call, incl. call overhead)", used);
        bytes32[32] memory siblings;
        bytes memory pin = abi.encodePacked(bytes32(uint256(5)), uint256(12345), siblings);
        gasBefore = gasleft();
        (success,) = h.staticcall(pin);
        used = gasBefore - gasleft();
        assertTrue(success);
        console.log("path of 32 compressions (one call)", used);
        console.log("  per compression", used / 32);
    }
}
