// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test, console } from "forge-std/Test.sol";
import { TransactVerifierP100T } from "../../src/contracts/seal/verifiers/TransactVerifierP100T.sol";
import { TransactP100TData } from "../../src/contracts/seal/verifiers/generated/TransactP100TData.sol";

contract TransactVerifierP100THarness is TransactVerifierP100T {
    constructor(address d) TransactVerifierP100T(d) { }

    /// Runs the verifier up to `stage` and returns that stage's raw memory dump.
    function run(bytes calldata proof, uint256[76] calldata pv, uint256 stage) external view {
        _verify(proof, pv, stage);
    }
}

/// TransactVerifierP100T against the flat Rust verifier (`seal-stark fixture-transact`): intermediate
/// values, honest transfer and withdraw proofs, and rejections.
contract TransactVerifierP100Test is Test {
    uint256 internal constant P = 2_130_706_433;
    string internal constant WITHDRAW_FIXTURE = "test/fixtures/seal/transact-withdraw-p100t.json";

    TransactVerifierP100THarness verifier;
    address data;
    bytes proof;
    uint256[76] pv;
    string json;
    bytes proof2;
    uint256[76] pv2;

    function setUp() public {
        data = address(new TransactP100TData());
        verifier = new TransactVerifierP100THarness(data);
        json = vm.readFile("test/fixtures/seal/transact-transfer-p100t.json");
        (proof, pv) = load(json);
        (proof2, pv2) = load(vm.readFile(WITHDRAW_FIXTURE));
    }

    function load(string memory fixture) internal pure returns (bytes memory proofBytes, uint256[76] memory values) {
        proofBytes = vm.parseJsonBytes(fixture, ".calldata");
        uint256[] memory publicValues = vm.parseJsonUintArray(fixture, ".pv");
        require(publicValues.length == 76, "pv length");
        for (uint256 i = 0; i < 76; i++) {
            values[i] = publicValues[i];
        }
    }

    function pack(string memory fixture, string memory key) internal pure returns (uint256 packed) {
        uint256[] memory coefficients = vm.parseJsonUintArray(fixture, key);
        for (uint256 i = 0; i < 5; i++) {
            packed |= coefficients[i] << (51 * i);
        }
    }

    function stage(
        bytes memory proofBytes,
        uint256[76] memory values,
        uint256 stageIndex
    ) internal view returns (bytes memory out) {
        bool success;
        (success, out) = address(verifier).staticcall(abi.encodeCall(verifier.run, (proofBytes, values, stageIndex)));
        require(success, "stage reverted");
    }

    function word(bytes memory b, uint256 i) internal pure returns (uint256 w) {
        assembly {
            w := mload(add(add(b, 32), mul(i, 32)))
        }
    }

    function accepts(bytes memory proofBytes, uint256[76] memory values) internal view returns (bool) {
        (bool success, bytes memory result) =
            address(verifier).staticcall(abi.encodeCall(verifier.verify, (proofBytes, values)));
        return success && result.length == 32 && abi.decode(result, (bool));
    }

    function checkTranscript(bytes memory out, string memory fixture) internal pure {
        assertEq(word(out, 0), pack(fixture, ".alpha"), "alpha");
        assertEq(word(out, 1), pack(fixture, ".zeta"), "zeta");
        assertEq(word(out, 2), pack(fixture, ".alphaPcs"), "alphaPcs");
        assertEq(word(out, 3), pack(fixture, ".beta0"), "beta0");
    }

    function test_transcript_challenges() public view {
        checkTranscript(stage(proof, pv, 1), json);
    }

    function test_transcript_challenges_withdraw() public view {
        checkTranscript(stage(proof2, pv2, 1), vm.readFile(WITHDRAW_FIXTURE));
    }

    function test_constraints_and_quotient() public view {
        bytes memory out = stage(proof, pv, 2);
        assertEq(word(out, 0), pack(json, ".folded"), "folded constraints");
        assertEq(word(out, 2), pack(json, ".quotient"), "quotient");
    }

    function report(string memory name, bytes memory proofBytes, uint256[76] memory values) internal view {
        bytes memory encodedCall = abi.encodeCall(verifier.verify, (proofBytes, values));
        uint256 gasBefore = gasleft();
        (bool success,) = address(verifier).staticcall(encodedCall);
        uint256 used = gasBefore - gasleft();
        assertTrue(success, name);
        // Transaction calldata of a direct verify call: selector, ABI head and the proof.
        uint256 zeros;
        for (uint256 i = 0; i < encodedCall.length; i++) {
            if (encodedCall[i] == 0) zeros++;
        }
        uint256 tokens = zeros + 4 * (encodedCall.length - zeros);
        console.log(name);
        console.log("  calldata bytes (ABI-encoded call)", encodedCall.length, "zero", zeros);
        console.log("  verify call gas (incl. call overhead)", used);
        console.log("  EIP-7623 floor 21000 + 10*tokens", 21_000 + 10 * tokens);
        console.log("  standard 21000 + 4*tokens + exec", 21_000 + 4 * tokens + used);
    }

    function test_verify_transfer() public view {
        report("transfer", proof, pv);
    }

    function test_verify_withdraw() public view {
        report("withdraw", proof2, pv2);
    }

    /// Verifies a fresh proof from `seal-stark demo-transact --out FILE` (`scripts/demo.sh`): set
    /// PQ3_TRANSACT_DEMO_PROOF to the file. Skipped when unset.
    function test_verify_demo_proof() public {
        string memory path = vm.envOr("PQ3_TRANSACT_DEMO_PROOF", string(""));
        if (bytes(path).length == 0) {
            vm.skip(true);
            return;
        }
        (bytes memory proofBytes, uint256[76] memory values) = load(vm.readFile(path));
        uint256 gasBefore = gasleft();
        bool success = accepts(proofBytes, values);
        uint256 used = gasBefore - gasleft();
        assertTrue(success, "fresh proof rejected");
        console.log("fresh transact proof: calldata bytes", proofBytes.length);
        console.log("fresh transact proof: verify gas (incl. call overhead)", used);
        values[54] = (values[54] + 1) % P; // a ctx limb
        assertFalse(accepts(proofBytes, values), "fresh proof accepted with a changed ctx");
        console.log("fresh transact proof: changed ctx limb rejected");
    }

    /// Every public value is bound: root, nullifiers, output commitments, pubAsset, publicOut and
    /// ctx (the last bound by the transcript only).
    function test_rejects_every_public_value_change() public view {
        for (uint256 i = 0; i < 76; i++) {
            uint256[76] memory values = pv2;
            values[i] = (values[i] + 1) % P;
            assertFalse(accepts(proof2, values), "changed public value accepted");
        }
    }

    function test_rejects_swapped_statements() public view {
        assertFalse(accepts(proof, pv2), "transfer proof for the withdraw statement");
        assertFalse(accepts(proof2, pv), "withdraw proof for the transfer statement");
    }

    function test_rejects_public_value_out_of_range() public {
        uint256[76] memory values = pv;
        values[40] = P;
        vm.expectRevert(abi.encodeWithSelector(TransactVerifierP100T.VerifyFailed.selector, 3));
        verifier.verify(proof, values);
    }

    /// Every byte of the proof is bound (transcript or Merkle hash): any change must revert.
    function testFuzz_rejects_any_byte_change(uint256 pos, uint8 x) public view {
        vm.assume(x != 0);
        pos = bound(pos, 0, proof.length - 1);
        bytes memory bad = bytes.concat(proof);
        bad[pos] = bad[pos] ^ bytes1(x);
        assertFalse(accepts(bad, pv), "tampered proof accepted");
    }

    function test_rejects_tampering() public view {
        uint256[10] memory positions =
            [uint256(0), 40, 100, 5000, 10_020, 12_000, 30_000, 45_000, 70_000, proof.length - 1];
        for (uint256 k = 0; k < positions.length; k++) {
            bytes memory bad = bytes.concat(proof);
            bad[positions[k]] = bad[positions[k]] ^ 0x01;
            assertFalse(accepts(bad, pv), "tampered proof accepted");
        }
    }

    function test_rejects_length_changes() public {
        bytes memory truncatedProof = new bytes(proof.length - 32);
        for (uint256 i = 0; i < truncatedProof.length; i++) {
            truncatedProof[i] = proof[i];
        }
        vm.expectRevert();
        verifier.verify(truncatedProof, pv);
        bytes memory paddedProof = bytes.concat(proof, new bytes(32));
        vm.expectRevert(abi.encodeWithSelector(TransactVerifierP100T.VerifyFailed.selector, 1));
        verifier.verify(paddedProof, pv);
        vm.expectRevert(abi.encodeWithSelector(TransactVerifierP100T.VerifyFailed.selector, 1));
        verifier.verify(new bytes(100), pv);
    }

    function test_rejects_non_canonical_opened_value() public {
        // First opened value (offset 96): set its first u32 (little endian) to P + 1.
        bytes memory bad = bytes.concat(proof);
        uint32 x = 2_130_706_434;
        for (uint256 i = 0; i < 4; i++) {
            // forge-lint: disable-next-line(unsafe-typecast)
            bad[96 + i] = bytes1(uint8(x >> (8 * i)));
        }
        vm.expectRevert(abi.encodeWithSelector(TransactVerifierP100T.VerifyFailed.selector, 2));
        verifier.verify(bad, pv);
    }

    function test_rejects_wrong_data_contract() public {
        vm.expectRevert(abi.encodeWithSelector(TransactVerifierP100T.VerifyFailed.selector, 11));
        new TransactVerifierP100THarness(address(this));
    }

    /// The constraint stage is a fixed function of its input: a call with a wrong length fails.
    function test_constraint_stage_rejects_bad_input() public {
        (bool success,) = verifier.OOD().call(hex"00");
        assertFalse(success);
    }
}

contract TransactVerifierP100TProfile is TransactVerifierP100Test {
    /// Cumulative gas at the end of each stage: 1 transcript, 2 constraint stage, 3 DEEP setup,
    /// 4 verify (queries, FRI, Merkle).
    function test_profile_stages() public view {
        bytes memory proofBytes = proof;
        uint256[76] memory values = pv;
        uint256 previousGas;
        for (uint256 stageIndex = 1; stageIndex <= 4; stageIndex++) {
            bytes memory encodedCall = stageIndex < 4
                ? abi.encodeCall(verifier.run, (proofBytes, values, stageIndex))
                : abi.encodeCall(verifier.verify, (proofBytes, values));
            uint256 gasBefore = gasleft();
            (bool success,) = address(verifier).staticcall(encodedCall);
            uint256 used = gasBefore - gasleft();
            require(success, "stage failed");
            console.log("stage", stageIndex, used, used - previousGas);
            previousGas = used;
        }
    }
}
