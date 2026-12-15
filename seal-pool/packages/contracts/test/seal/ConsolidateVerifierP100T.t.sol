// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test, console } from "forge-std/Test.sol";
import { ConsolidateVerifierP100T } from "../../src/contracts/seal/verifiers/ConsolidateVerifierP100T.sol";
import { ConsolidateP100TData } from "../../src/contracts/seal/verifiers/generated/ConsolidateP100TData.sol";

contract ConsolidateVerifierP100THarness is ConsolidateVerifierP100T {
    constructor(address d) ConsolidateVerifierP100T(d) { }

    /// Runs the verifier up to `stage` and returns that stage's raw memory dump.
    function run(bytes calldata proof, uint256[173] calldata pv, uint256 stage) external view {
        _verify(proof, pv, stage);
    }
}

/// ConsolidateVerifierP100T against the flat Rust verifier (`seal-stark fixture-consolidate`):
/// intermediate values, honest 8 → 1 and 3 + 5 dummies → 1 proofs, and rejections.
contract ConsolidateVerifierP100Test is Test {
    uint256 internal constant P = 2_130_706_433;

    ConsolidateVerifierP100THarness v;
    address data;
    bytes proof;
    uint256[173] pv;
    string json;
    string json2;
    bytes proof2;
    uint256[173] pv2;

    function setUp() public {
        data = address(new ConsolidateP100TData());
        v = new ConsolidateVerifierP100THarness(data);
        json = vm.readFile("test/fixtures/seal/consolidate-eight-p100t.json");
        (proof, pv) = load(json);
        json2 = vm.readFile("test/fixtures/seal/consolidate-three-p100t.json");
        (proof2, pv2) = load(json2);
    }

    function load(string memory j) internal pure returns (bytes memory p, uint256[173] memory q) {
        p = vm.parseJsonBytes(j, ".calldata");
        uint256[] memory a = vm.parseJsonUintArray(j, ".pv");
        require(a.length == 173, "pv length");
        for (uint256 i = 0; i < 173; i++) {
            q[i] = a[i];
        }
    }

    function pack(string memory j, string memory key) internal pure returns (uint256 e) {
        uint256[] memory c = vm.parseJsonUintArray(j, key);
        for (uint256 i = 0; i < 5; i++) {
            e |= c[i] << (51 * i);
        }
    }

    function stage(bytes memory p, uint256[173] memory q, uint256 s)
        internal
        view
        returns (bytes memory out)
    {
        bool ok;
        (ok, out) = address(v).staticcall(abi.encodeCall(v.run, (p, q, s)));
        require(ok, "stage reverted");
    }

    function word(bytes memory b, uint256 i) internal pure returns (uint256 w) {
        assembly {
            w := mload(add(add(b, 32), mul(i, 32)))
        }
    }

    function accepts(bytes memory p, uint256[173] memory q) internal view returns (bool) {
        (bool ok, bytes memory ret) = address(v).staticcall(abi.encodeCall(v.verify, (p, q)));
        return ok && ret.length == 32 && abi.decode(ret, (bool));
    }

    function checkTranscript(string memory j, bytes memory p, uint256[173] memory q) internal view {
        bytes memory out = stage(p, q, 1);
        assertEq(word(out, 0), pack(j, ".alpha"), "alpha");
        assertEq(word(out, 1), pack(j, ".zeta"), "zeta");
        assertEq(word(out, 2), pack(j, ".alphaPcs"), "alphaPcs");
        assertEq(word(out, 3), pack(j, ".beta0"), "beta0");
        assertEq(word(out, 4), pack(j, ".beta1"), "beta1");
        assertEq(word(out, 5), pack(j, ".beta2"), "beta2");
        assertEq(word(out, 6), pack(j, ".beta3"), "beta3");
    }

    function checkConstraints(string memory j, bytes memory p, uint256[173] memory q) internal view {
        bytes memory out = stage(p, q, 2);
        assertEq(word(out, 0), pack(j, ".folded"), "folded constraints");
        assertEq(word(out, 2), pack(j, ".quotient"), "quotient");
    }

    function test_transcript_challenges() public view {
        checkTranscript(json, proof, pv);
        checkTranscript(json2, proof2, pv2);
    }

    function test_constraints_and_quotient() public view {
        checkConstraints(json, proof, pv);
        checkConstraints(json2, proof2, pv2);
    }

    function report(string memory name, bytes memory p, uint256[173] memory q) internal view {
        bytes memory cdata = abi.encodeCall(v.verify, (p, q));
        uint256 g = gasleft();
        (bool ok,) = address(v).staticcall(cdata);
        uint256 used = g - gasleft();
        assertTrue(ok, name);
        uint256 zeros;
        for (uint256 i = 0; i < cdata.length; i++) {
            if (cdata[i] == 0) zeros++;
        }
        uint256 tokens = zeros + 4 * (cdata.length - zeros);
        console.log(name);
        console.log("  calldata bytes (ABI-encoded call)", cdata.length, "zero", zeros);
        console.log("  verify call gas (incl. call overhead)", used);
        console.log("  EIP-7623 floor 21000 + 10*tokens", 21_000 + 10 * tokens);
        console.log("  standard 21000 + 4*tokens + exec", 21_000 + 4 * tokens + used);
    }

    function test_verify_eight() public view {
        report("8 -> 1", proof, pv);
    }

    function test_verify_three_and_dummies() public view {
        report("3 + 5 dummies -> 1", proof2, pv2);
    }

    /// Every public value is bound: root, the 8 nullifiers, cmOut and ctx (the last bound by
    /// the transcript only).
    function test_rejects_every_public_value_change() public view {
        for (uint256 i = 0; i < 173; i++) {
            uint256[173] memory q = pv2;
            q[i] = (q[i] + 1) % P;
            assertFalse(accepts(proof2, q), "changed public value accepted");
        }
    }

    function test_rejects_swapped_statements() public view {
        assertFalse(accepts(proof, pv2), "8 -> 1 proof for the other statement");
        assertFalse(accepts(proof2, pv), "3 -> 1 proof for the other statement");
    }

    function test_rejects_public_value_out_of_range() public {
        uint256[173] memory q = pv;
        q[80] = P;
        vm.expectRevert(abi.encodeWithSelector(ConsolidateVerifierP100T.VerifyFailed.selector, 3));
        v.verify(proof, q);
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
            [uint256(0), 40, 100, 5000, 10_020, 12_000, 30_000, 50_000, 75_000, proof.length - 1];
        for (uint256 k = 0; k < positions.length; k++) {
            bytes memory bad = bytes.concat(proof);
            bad[positions[k]] = bad[positions[k]] ^ 0x01;
            assertFalse(accepts(bad, pv), "tampered proof accepted");
        }
    }

    function test_rejects_length_changes() public {
        bytes memory shortp = new bytes(proof.length - 32);
        for (uint256 i = 0; i < shortp.length; i++) {
            shortp[i] = proof[i];
        }
        vm.expectRevert();
        v.verify(shortp, pv);
        bytes memory longp = bytes.concat(proof, new bytes(32));
        vm.expectRevert(abi.encodeWithSelector(ConsolidateVerifierP100T.VerifyFailed.selector, 1));
        v.verify(longp, pv);
        vm.expectRevert(abi.encodeWithSelector(ConsolidateVerifierP100T.VerifyFailed.selector, 1));
        v.verify(new bytes(100), pv);
    }

    function test_rejects_non_canonical_opened_value() public {
        bytes memory bad = bytes.concat(proof);
        uint32 x = 2_130_706_434;
        for (uint256 i = 0; i < 4; i++) {
            // forge-lint: disable-next-line(unsafe-typecast)
            bad[96 + i] = bytes1(uint8(x >> (8 * i)));
        }
        vm.expectRevert(abi.encodeWithSelector(ConsolidateVerifierP100T.VerifyFailed.selector, 2));
        v.verify(bad, pv);
    }

    function test_rejects_wrong_data_contract() public {
        vm.expectRevert(abi.encodeWithSelector(ConsolidateVerifierP100T.VerifyFailed.selector, 11));
        new ConsolidateVerifierP100THarness(address(this));
    }

    function test_constraint_stage_rejects_bad_input() public {
        (bool ok,) = v.OOD().call(hex"00");
        assertFalse(ok);
    }
}

contract ConsolidateVerifierP100TProfile is ConsolidateVerifierP100Test {
    /// Cumulative gas at the end of each stage: 1 transcript, 2 constraint stage, 3 DEEP setup,
    /// 4 verify (queries, FRI, Merkle).
    function test_profile_stages() public view {
        bytes memory p = proof;
        uint256[173] memory q = pv;
        uint256 prev;
        for (uint256 s = 1; s <= 4; s++) {
            bytes memory cdata =
                s < 4 ? abi.encodeCall(v.run, (p, q, s)) : abi.encodeCall(v.verify, (p, q));
            uint256 g = gasleft();
            (bool ok,) = address(v).staticcall(cdata);
            uint256 used = g - gasleft();
            require(ok, "stage failed");
            console.log("stage", s, used, used - prev);
            prev = used;
        }
    }
}
