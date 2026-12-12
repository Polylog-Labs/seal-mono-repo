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

    function call(bytes memory input) internal view returns (bool ok, bytes memory out) {
        (ok, out) = h.staticcall(input);
    }

    function test_permutation_vectors() public view {
        for (uint256 k = 0; k < 4; k++) {
            string memory key = string.concat(".perms[", vm.toString(k), "]");
            uint256[] memory x = vm.parseJsonUintArray(json, string.concat(key, ".input"));
            uint256[] memory y = vm.parseJsonUintArray(json, string.concat(key, ".output"));
            (bool ok, bytes memory out) = call(abi.encodePacked(x));
            assertTrue(ok, "permute reverted");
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
            (bool ok, bytes memory out) = call(abi.encode(l, r));
            assertTrue(ok);
            assertEq(abi.decode(out, (bytes32)), e, "compress");
        }
    }

    function test_zero_subtrees() public view {
        bytes32[] memory z = vm.parseJsonBytes32Array(json, ".zeros");
        assertEq(z.length, 33);
        for (uint256 i = 0; i < 32; i++) {
            (bool ok, bytes memory out) = call(abi.encode(z[i], z[i]));
            assertTrue(ok);
            assertEq(abi.decode(out, (bytes32)), z[i + 1], "zeros");
        }
    }

    function test_path_vector() public view {
        bytes32 leaf = vm.parseJsonBytes32(json, ".path.leaf");
        uint256 index = vm.parseJsonUint(json, ".path.index");
        bytes32[] memory s = vm.parseJsonBytes32Array(json, ".path.siblings");
        bytes32[] memory nodes = vm.parseJsonBytes32Array(json, ".path.nodes");
        bytes32[32] memory sib;
        for (uint256 i = 0; i < 32; i++) {
            sib[i] = s[i];
        }
        (bool ok, bytes memory out) = call(abi.encodePacked(leaf, index, sib));
        assertTrue(ok, "path reverted");
        bytes32[32] memory got = abi.decode(out, (bytes32[32]));
        for (uint256 i = 0; i < 32; i++) {
            assertEq(got[i], nodes[i], "path node");
        }
    }

    function test_rejects_non_canonical_and_bad_lengths() public view {
        (bool ok,) = call(abi.encode(bytes32(uint256(2130706433)), bytes32(0)));
        assertFalse(ok, "limb = P accepted");
        (ok,) = call(abi.encode(bytes32(uint256(2130706433) << 224), bytes32(0)));
        assertFalse(ok, "top limb = P accepted");
        (ok,) = call(new bytes(63));
        assertFalse(ok);
        (ok,) = call(new bytes(0));
        assertFalse(ok);
    }

    function test_gas() public view {
        bytes memory input = abi.encode(bytes32(uint256(1)), bytes32(uint256(2)));
        uint256 g = gasleft();
        (bool ok,) = h.staticcall(input);
        uint256 used = g - gasleft();
        assertTrue(ok);
        console.log("compress (one call, incl. call overhead)", used);
        bytes32[32] memory sib;
        bytes memory pin = abi.encodePacked(bytes32(uint256(5)), uint256(12345), sib);
        g = gasleft();
        (ok,) = h.staticcall(pin);
        used = g - gasleft();
        assertTrue(ok);
        console.log("path of 32 compressions (one call)", used);
        console.log("  per compression", used / 32);
    }
}
