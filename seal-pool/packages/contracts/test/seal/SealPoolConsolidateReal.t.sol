// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { Test, console } from "forge-std/Test.sol";
import { SealPool } from "../../src/contracts/seal/pool/SealPool.sol";
import { TransactVerifierP100T } from "../../src/contracts/seal/verifiers/TransactVerifierP100T.sol";
import { TransactP100TData } from "../../src/contracts/seal/verifiers/generated/TransactP100TData.sol";
import { ConsolidateVerifierP100T } from "../../src/contracts/seal/verifiers/ConsolidateVerifierP100T.sol";
import { ConsolidateP100TData } from "../../src/contracts/seal/verifiers/generated/ConsolidateP100TData.sol";
import { MockERC20 } from "./mocks/MockERC20.sol";

/// The `cool` cheatcode of Foundry 1.5.1. The package's pinned forge-std declares no `Vm.cool`.
interface VmCool {
    function cool(address target) external;
}

/// SealPool with the real TransactVerifierP100T and ConsolidateVerifierP100T and real ZK proofs
/// (`seal-stark fixture-pool-consolidate`, seeded): four deposits (three of one token, one of ETH), a relayed
/// consolidation of the three token notes (3 real inputs + 5 dummies → 1 note of 600) and a
/// withdraw of the merged note with transact. The proofs bind the pool's address, so it and the
/// token are deployed there (`deployCodeTo`).
///
/// Gas: the call's execution gas measured with the touched accounts cooled (`vm.cool`), plus
/// `max(21000 + 4·tokens + exec, 21000 + 10·tokens)` (EIP-7623), as in SealPoolReal.t.sol.
contract SealPoolConsolidateRealTest is Test {
    uint256 internal constant N_IN = 8;

    string internal json;
    SealPool internal pool;
    TransactVerifierP100T internal verifier;
    ConsolidateVerifierP100T internal consolidationVerifier;
    MockERC20 internal token;
    address internal hasher;
    address internal relayer;
    address internal alice;

    function setUp() public {
        json = vm.readFile("test/fixtures/seal/pool-consolidate-p100t.json");
        assertEq(vm.parseJsonUint(json, ".chainId"), block.chainid, "chain id");
        vm.warp(vm.parseJsonUint(json, ".now"));
        relayer = vm.parseJsonAddress(json, ".relayer");
        alice = vm.parseJsonAddress(json, ".alice");
        vm.deal(relayer, 1);
        vm.deal(alice, 1);

        verifier = new TransactVerifierP100T(address(new TransactP100TData()));
        consolidationVerifier = new ConsolidateVerifierP100T(address(new ConsolidateP100TData()));
        hasher = deployCode("Poseidon1KB16.sol:Poseidon1KB16");
        address asset = vm.parseJsonAddress(json, ".token");
        deployCodeTo("test/seal/mocks/MockERC20.sol:MockERC20", asset);
        token = MockERC20(asset);
        address p = vm.parseJsonAddress(json, ".pool");
        // No Aave, WETH or batch root verifier; the consolidation verifier is the sixth.
        deployCodeTo(
            "SealPool.sol:SealPool",
            abi.encode(
                verifier, hasher, address(0), address(0), address(0), consolidationVerifier, address(this)
            ),
            p
        );
        pool = SealPool(payable(p));
        pool.registerPosition(address(0), 0);
        pool.registerPosition(address(token), 0);

        token.mint(address(this), 1e30);
        token.approve(address(pool), type(uint256).max);
        for (uint256 i = 0;; ++i) {
            string memory k = string.concat(".deposits[", vm.toString(i), "]");
            if (!vm.keyExistsJson(json, k)) break;
            address tk = vm.parseJsonAddress(json, string.concat(k, ".token"));
            uint256 amount = vm.parseJsonUint(json, string.concat(k, ".amount"));
            (bytes32 commitment,) = pool.deposit{ value: tk == address(0) ? amount : 0 }(
                tk,
                amount,
                vm.parseJsonBytes32(json, string.concat(k, ".pre")),
                vm.parseJsonUint(json, string.concat(k, ".mode")),
                bytes32(0)
            );
            assertEq(commitment, vm.parseJsonBytes32(json, string.concat(k, ".cm")), "deposit cm");
        }
        assertEq(pool.currentRoot(), vm.parseJsonBytes32(json, ".root0"), "root after deposits");
    }

    // ---------------------------------------------------------------- fixture

    function consolidateCall() internal view returns (bytes memory) {
        uint256[] memory a = vm.parseJsonUintArray(json, ".consolidate.pv");
        require(a.length == 93, "pv length");
        uint256[93] memory values;
        for (uint256 i = 0; i < 93; ++i) {
            values[i] = a[i];
        }
        return abi.encodeCall(
            pool.consolidate,
            (
                vm.parseJsonBytes(json, ".consolidate.proof"),
                values,
                vm.parseJsonAddress(json, ".consolidate.relayer"),
                vm.parseJsonBytes32(json, ".consolidate.memoHash"),
                vm.parseJsonBytes32(json, ".consolidate.hint"),
                vm.parseJsonUint(json, ".consolidate.expiry")
            )
        );
    }

    function withdrawCall() internal view returns (bytes memory) {
        uint256[] memory a = vm.parseJsonUintArray(json, ".withdraw.pv");
        require(a.length == 76, "pv length");
        uint256[76] memory values;
        for (uint256 i = 0; i < 76; ++i) {
            values[i] = a[i];
        }
        return abi.encodeCall(
            pool.transact,
            (
                vm.parseJsonBytes(json, ".withdraw.proof"),
                values,
                vm.parseJsonAddress(json, ".withdraw.recipient"),
                vm.parseJsonAddress(json, ".withdraw.relayer"),
                vm.parseJsonUint(json, ".withdraw.fee"),
                vm.parseJsonBytes32(json, ".withdraw.actionHash"),
                vm.parseJsonBytes32(json, ".withdraw.memoHash"),
                vm.parseJsonBytes32(json, ".withdraw.hint"),
                vm.parseJsonUint(json, ".withdraw.expiry")
            )
        );
    }

    function fixtureNullifier(string memory name, uint256 i) internal view returns (bytes32) {
        return vm.parseJsonBytes32(json, string.concat(".", name, ".nf[", vm.toString(i), "]"));
    }

    // ---------------------------------------------------------------- gas

    /// `max(21000 + 4·tokens + exec, 21000 + 10·tokens)`.
    function txGas(bytes memory cdata, uint256 exec) internal pure returns (uint256) {
        uint256 zeros;
        for (uint256 i = 0; i < cdata.length; ++i) {
            if (cdata[i] == 0) zeros++;
        }
        uint256 tokens = zeros + 4 * (cdata.length - zeros);
        uint256 standard = 21_000 + 4 * tokens + exec;
        uint256 floor = 21_000 + 10 * tokens;
        return standard > floor ? standard : floor;
    }

    /// Calls the pool from `from` with every touched account cold; reverts with the call's
    /// error. Returns the transaction gas and logs it with the execution gas.
    function run(string memory label, address from, bytes memory cdata)
        internal
        returns (uint256 total)
    {
        address[10] memory touched = [
            address(pool),
            address(verifier),
            verifier.OOD(),
            verifier.DATA(),
            address(consolidationVerifier),
            consolidationVerifier.OOD(),
            consolidationVerifier.DATA(),
            hasher,
            address(token),
            alice
        ];
        for (uint256 i = 0; i < touched.length; ++i) {
            VmCool(address(vm)).cool(touched[i]);
        }
        vm.prank(from);
        uint256 g = gasleft();
        (bool ok, bytes memory ret) = address(pool).call(cdata);
        uint256 exec = g - gasleft();
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
        total = txGas(cdata, exec);
        console.log(label);
        console.log("    calldata bytes", cdata.length, "exec", exec);
        console.log("    tx gas", total);
    }

    function doConsolidate() internal returns (uint256) {
        pool.commitRoot();
        return run("consolidate (relayed, 3 notes + 5 dummies -> 1)", relayer, consolidateCall());
    }

    // ---------------------------------------------------------------- flows

    function test_consolidate_then_withdraw_merged_note() public {
        uint256 leaves = pool.nextIndex();
        uint256 inPool = token.balanceOf(address(pool));
        doConsolidate();
        assertEq(pool.nextIndex(), leaves + 1, "one leaf");
        for (uint256 i = 0; i < N_IN; ++i) {
            assertTrue(pool.nullifierSpent(fixtureNullifier("consolidate", i)), "nullifier spent");
        }
        assertEq(pool.currentRoot(), vm.parseJsonBytes32(json, ".root1"), "root after merge");
        assertEq(token.balanceOf(address(pool)), inPool, "nothing leaves the pool");

        pool.commitRoot();
        uint256 merged = vm.parseJsonUint(json, ".consolidate.shares");
        run("withdraw of the merged note (self-submitted)", alice, withdrawCall());
        assertEq(token.balanceOf(alice), merged, "merged note paid out");
        assertEq(token.balanceOf(address(pool)), inPool - merged, "pool balance");
    }

    function test_consolidate_against_uncommitted_root() public {
        // The pool commits the current root itself (extra hashing in the same transaction).
        run("consolidate (relayed, root committed in the call)", relayer, consolidateCall());
        assertEq(pool.currentRoot(), vm.parseJsonBytes32(json, ".root1"), "root after merge");
    }

    function test_third_party_may_submit_consolidation() public {
        pool.commitRoot();
        address submitter = makeAddr("third-party submitter");
        assertNotEq(submitter, relayer);
        run("consolidate (third-party submitter)", submitter, consolidateCall());
        assertEq(pool.currentRoot(), vm.parseJsonBytes32(json, ".root1"), "root after merge");
    }

    function test_replay_reverts() public {
        doConsolidate();
        bytes memory c = consolidateCall();
        vm.prank(relayer);
        (bool success, bytes memory result) = address(pool).call(c);
        assertFalse(success, "replay");
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(bytes4(result), SealPool.AlreadySpent.selector);
    }

    function test_tampered_output_reverts() public {
        pool.commitRoot();
        bytes memory c = consolidateCall();
        // pv[72] (first limb of cmOut) sits at 4 + 32 (proof offset) + 72·32 of the call.
        uint256 outputOffset = 4 + 32 + 72 * 32 + 31;
        c[outputOffset] = bytes1(uint8(c[outputOffset]) ^ 1);
        vm.prank(relayer);
        (bool success,) = address(pool).call(c);
        assertFalse(success, "changed output commitment");
    }
}
