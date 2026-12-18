// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test, console } from "forge-std/Test.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";

/// Meters only the public-value prefix of the sixteen-slot statement (§B.3).
contract BatchStatementBudget {
    uint256 internal constant COUNT = 16 * 76;
    uint256 internal constant P = 2_130_706_433;
    uint256 internal constant R_MONTY = 33_554_430;

    error WrongLength();

    function words(uint256[1216] calldata values) external pure returns (bytes32) {
        uint256 offset;
        assembly ("memory-safe") { offset := values }
        return digest(offset, 32);
    }

    function packed(bytes calldata values) external pure returns (bytes32) {
        if (values.length != COUNT * 4) revert WrongLength();
        uint256 offset;
        assembly ("memory-safe") { offset := values.offset }
        return digest(offset, 4);
    }

    /// The root statement already hashes exactly these Montgomery little-endian bytes.
    function montgomery(bytes calldata values) external pure returns (bytes32) {
        if (values.length != COUNT * 4) revert WrongLength();
        uint256 bad;
        assembly ("memory-safe") {
            // The low byte in each big-endian calldata lane is the field word's high byte.
            // Values with a high byte below 0x7f are canonical regardless of the other bytes.
            let ones := 0x0000000100000001000000010000000100000001000000010000000100000001
            let top := mul(ones, 0x80)
            let low := mul(ones, 0x7f)
            for { let i := 0 } lt(i, COUNT) { i := add(i, 8) } {
                let src := add(values.offset, mul(i, 4))
                let w := calldataload(src)
                if and(or(w, add(and(w, low), ones)), top) {
                    for { let lane := 0 } lt(lane, 8) { lane := add(lane, 1) } {
                        let raw := shr(224, calldataload(add(src, mul(lane, 4))))
                        let high := and(raw, 0xff)
                        if or(gt(high, 0x7f), and(eq(high, 0x7f), iszero(iszero(shr(8, raw))))) {
                            bad := add(add(i, lane), 1)
                            break
                        }
                    }
                    if bad { break }
                }
            }
        }
        if (bad != 0) revert TransactPV.NonCanonicalValue(bad - 1);
        return keccak256(values);
    }

    function digest(uint256 offset, uint256 stride) private pure returns (bytes32 result) {
        uint256 bad;
        assembly ("memory-safe") {
            let buf := mload(0x40)
            let shift := mul(sub(32, stride), 8)
            for { let i := 0 } lt(i, COUNT) { i := add(i, 1) } {
                let x := shr(shift, calldataload(add(offset, mul(i, stride))))
                if iszero(lt(x, P)) {
                    bad := add(i, 1)
                    break
                }
                let montgomery := mulmod(x, R_MONTY, P)
                montgomery := or(
                    or(shl(24, and(montgomery, 0xff)), shl(8, and(montgomery, 0xff00))),
                    or(and(shr(8, montgomery), 0xff00), shr(24, montgomery))
                )
                mstore(add(buf, shl(2, i)), shl(224, montgomery))
            }
            result := keccak256(buf, mul(COUNT, 4))
        }
        if (bad != 0) revert TransactPV.NonCanonicalValue(bad - 1);
    }
}

contract BatchStatementBudgetTest is Test {
    BatchStatementBudget private meter;

    function setUp() public {
        meter = new BatchStatementBudget();
    }

    function test_statement_budget() public view {
        string memory json = vm.readFile("test/fixtures/seal/batch/batch.json");
        uint256[1216] memory words;
        bytes memory packed = new bytes(4 * words.length);
        bytes memory monty = new bytes(packed.length);
        for (uint256 slotIndex; slotIndex < 16; ++slotIndex) {
            uint256[] memory row =
                vm.parseJsonUintArray(json, string.concat(".slotValues[", vm.toString(slotIndex), "]"));
            assertEq(row.length, 76);
            for (uint256 k; k < row.length; ++k) {
                uint256 x = row[k];
                uint256 montgomery = mulmod(x, 33_554_430, 2_130_706_433);
                uint256 j = slotIndex * 76 + k;
                words[j] = x;
                for (uint256 b; b < 4; ++b) {
                    packed[4 * j + b] = bytes32(x)[28 + b];
                    monty[4 * j + b] = bytes32(montgomery)[31 - b];
                }
            }
        }
        assertEq(keccak256(monty), vm.parseJsonBytes32(json, ".digest"), "the fixture's statement digest");
        measure(abi.encodeCall(meter.words, (words)), keccak256(monty));
        measure(abi.encodeCall(meter.packed, (packed)), keccak256(monty));
        measure(abi.encodeCall(meter.montgomery, (monty)), keccak256(monty));
    }

    function measure(bytes memory data, bytes32 expected) private view {
        address target = address(meter);
        // Identical, already-warm account access for all calls.
        require(target.code.length != 0);
        uint256 start = gasleft();
        (bool success, bytes memory result) = target.staticcall(data);
        uint256 execution = start - gasleft();
        require(success);
        assertEq(abi.decode(result, (bytes32)), expected);
        uint256 intrinsic;
        for (uint256 i; i < data.length; ++i) {
            intrinsic += data[i] == 0 ? 4 : 16;
        }
        console.log("bytes, calldata gas, call gas", data.length, intrinsic, execution);
    }

    function test_rejects_noncanonical_last_value() public {
        bytes memory packed = new bytes(4864);
        packed[4860] = 0x7f;
        packed[4863] = 0x01;
        vm.expectRevert(abi.encodeWithSelector(TransactPV.NonCanonicalValue.selector, 1215));
        meter.packed(packed);
    }

    function test_montgomery_boundaries_at_every_lane() public {
        bytes memory data = new bytes(4864);
        for (uint256 i = 1208; i < 1216; ++i) {
            data[4 * i + 3] = 0x7f; // p - 1
            assertEq(meter.montgomery(data), keccak256(data));
            data[4 * i] = 0x01; // p
            vm.expectRevert(abi.encodeWithSelector(TransactPV.NonCanonicalValue.selector, i));
            meter.montgomery(data);
            data[4 * i] = 0;
            data[4 * i + 3] = 0x80;
            vm.expectRevert(abi.encodeWithSelector(TransactPV.NonCanonicalValue.selector, i));
            meter.montgomery(data);
            data[4 * i + 3] = 0;
        }
    }

    function test_rejects_short_packed_statement() public {
        vm.expectRevert(BatchStatementBudget.WrongLength.selector);
        meter.packed(new bytes(4863));
    }
}
