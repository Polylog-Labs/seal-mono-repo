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

    TransactVerifierP100T tv;
    ConsolidateVerifierP100T cv;

    function setUp() public {
        tv = new TransactVerifierP100T(address(new TransactP100TData()));
        cv = new ConsolidateVerifierP100T(address(new ConsolidateP100TData()));
    }

    /// The proof and public values of the result at `$name`, or skip.
    function result(string memory name) internal returns (bool, bytes memory, uint256[] memory) {
        string memory path = vm.envOr(name, string(""));
        if (bytes(path).length == 0) {
            vm.skip(true);
            return (false, "", new uint256[](0));
        }
        string memory j = vm.readFile(path);
        return (true, vm.parseJsonBytes(j, ".proof"), vm.parseJsonUintArray(j, ".publicValues"));
    }

    function test_verify_wasm_transact() public {
        (bool ok, bytes memory proof, uint256[] memory a) = result("SEAL_WASM_TRANSACT_PROOF");
        if (!ok) return;
        require(a.length == 124, "pv length");
        uint256[124] memory pv;
        for (uint256 i = 0; i < 124; i++) {
            pv[i] = a[i];
        }
        uint256 g = gasleft();
        assertTrue(tv.verify(proof, pv), "wasm transact proof rejected");
        console.log("wasm transact proof: bytes", proof.length, "verify gas", g - gasleft());
        pv[TRANSACT_CTX_LIMB] = (pv[TRANSACT_CTX_LIMB] + 1) % P;
        (bool ok2, bytes memory ret) = address(tv).staticcall(abi.encodeCall(tv.verify, (proof, pv)));
        assertFalse(ok2 && abi.decode(ret, (bool)), "accepted with a changed ctx");
    }

    function test_verify_wasm_consolidate() public {
        (bool ok, bytes memory proof, uint256[] memory a) = result("SEAL_WASM_CONSOLIDATE_PROOF");
        if (!ok) return;
        require(a.length == 173, "pv length");
        uint256[173] memory pv;
        for (uint256 i = 0; i < 173; i++) {
            pv[i] = a[i];
        }
        uint256 g = gasleft();
        assertTrue(cv.verify(proof, pv), "wasm consolidate proof rejected");
        console.log("wasm consolidate proof: bytes", proof.length, "verify gas", g - gasleft());
        pv[CONSOLIDATE_CTX_LIMB] = (pv[CONSOLIDATE_CTX_LIMB] + 1) % P;
        (bool ok2, bytes memory ret) = address(cv).staticcall(abi.encodeCall(cv.verify, (proof, pv)));
        assertFalse(ok2 && abi.decode(ret, (bool)), "accepted with a changed ctx");
    }
}
