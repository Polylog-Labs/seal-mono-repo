// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test, console } from "forge-std/Test.sol";
import { TransactVerifierP100T } from "../../src/contracts/seal/verifiers/TransactVerifierP100T.sol";
import { TransactP100TData } from "../../src/contracts/seal/verifiers/generated/TransactP100TData.sol";
import { ConsolidateVerifierP100T } from "../../src/contracts/seal/verifiers/ConsolidateVerifierP100T.sol";
import { ConsolidateP100TData } from "../../src/contracts/seal/verifiers/generated/ConsolidateP100TData.sol";

/// Fresh proofs of the browser prover (`seal-wasm`, docs/SPEC.md §7) verified by the real
/// verifiers. `scripts/test-wasm.sh` proves with WASM under Node (OS randomness) and points
/// SEAL_WASM_TRANSACT_PROOF and SEAL_WASM_CONSOLIDATE_PROOF at the results (`proof`,
/// `publicValues`); each test is skipped when its variable is unset.
contract WasmProofTest is Test {
    uint256 internal constant P = 2_130_706_433;
    /// A ctx limb of each statement (SPEC §2.2, §6.2).
    uint256 internal constant TRANSACT_CTX_LIMB = 62;
    uint256 internal constant CONSOLIDATE_CTX_LIMB = 80;

    TransactVerifierP100T transactVerifier;
    ConsolidateVerifierP100T consolidationVerifier;

    function setUp() public {
        transactVerifier = new TransactVerifierP100T(address(new TransactP100TData()));
        consolidationVerifier = new ConsolidateVerifierP100T(address(new ConsolidateP100TData()));
    }

    /// The proof and public values of the result at `$name`, or skip.
    function result(string memory name) internal returns (bool, bytes memory, uint256[] memory) {
        string memory path = vm.envOr(name, string(""));
        if (bytes(path).length == 0) {
            vm.skip(true);
            return (false, "", new uint256[](0));
        }
        string memory json = vm.readFile(path);
        return (true, vm.parseJsonBytes(json, ".proof"), vm.parseJsonUintArray(json, ".publicValues"));
    }

    function test_verify_wasm_transact() public {
        (bool success, bytes memory proof, uint256[] memory publicValues) = result("SEAL_WASM_TRANSACT_PROOF");
        if (!success) return;
        require(publicValues.length == 76, "pv length");
        uint256[76] memory values;
        for (uint256 i = 0; i < 76; i++) {
            values[i] = publicValues[i];
        }
        uint256 gasBefore = gasleft();
        assertTrue(transactVerifier.verify(proof, values), "wasm transact proof rejected");
        console.log("wasm transact proof: bytes", proof.length, "verify gas", gasBefore - gasleft());
        values[TRANSACT_CTX_LIMB] = (values[TRANSACT_CTX_LIMB] + 1) % P;
        (bool callSucceeded, bytes memory returnData) =
            address(transactVerifier).staticcall(abi.encodeCall(transactVerifier.verify, (proof, values)));
        assertFalse(callSucceeded && abi.decode(returnData, (bool)), "accepted with a changed ctx");
    }

    function test_verify_wasm_consolidate() public {
        (bool success, bytes memory proof, uint256[] memory publicValues) = result("SEAL_WASM_CONSOLIDATE_PROOF");
        if (!success) return;
        require(publicValues.length == 93, "pv length");
        uint256[93] memory values;
        for (uint256 i = 0; i < 93; i++) {
            values[i] = publicValues[i];
        }
        uint256 gasBefore = gasleft();
        assertTrue(consolidationVerifier.verify(proof, values), "wasm consolidate proof rejected");
        console.log("wasm consolidate proof: bytes", proof.length, "verify gas", gasBefore - gasleft());
        values[CONSOLIDATE_CTX_LIMB] = (values[CONSOLIDATE_CTX_LIMB] + 1) % P;
        (bool callSucceeded, bytes memory returnData) =
            address(consolidationVerifier).staticcall(abi.encodeCall(consolidationVerifier.verify, (proof, values)));
        assertFalse(callSucceeded && abi.decode(returnData, (bool)), "accepted with a changed ctx");
    }
}
