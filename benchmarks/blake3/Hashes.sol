// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

/// Standalone research implementation of unkeyed BLAKE3, 32-byte output.
/// Includes the chunk tree for messages longer than 1024 bytes.
library Blake3 {
    bytes32 private constant IV = hex"67e6096a85ae67bb72f36e3c3af54fa57f520e518c68059babd9831f19cde05b";

    function digest(bytes memory input) internal pure returns (bytes32) {
        uint256 start;
        assembly ("memory-safe") { start := add(input, 32) }
        return subtree(start, input.length, 0, 8);
    }

    function subtree(uint256 p, uint256 length, uint256 counter, uint256 rootFlag) private pure returns (bytes32 cv) {
        if (length > 1024) {
            uint256 split = 1024;
            while (2 * split < length) split *= 2;
            bytes32 left = subtree(p, split, counter, 0);
            bytes32 right = subtree(p + split, length - split, counter + split / 1024, 0);
            uint256 parent;
            assembly ("memory-safe") {
                parent := mload(64)
                mstore(parent, left)
                mstore(add(parent, 32), right)
                mstore(64, add(parent, 64))
            }
            return compress(IV, parent, 0, 64, 4 | rootFlag);
        }
        cv = IV;
        uint256 flag = 1;
        while (length > 64) {
            cv = compress(cv, p, counter, 64, flag);
            flag = 0;
            length -= 64;
            p += 64;
        }
        if (length < 64) {
            uint256 tail;
            assembly ("memory-safe") {
                tail := mload(64)
                mstore(tail, 0)
                mstore(add(tail, 32), 0)
                mcopy(tail, p, length)
                mstore(64, add(tail, 64))
            }
            p = tail;
        }
        return compress(cv, p, counter, length, flag | 2 | rootFlag);
    }

    function compress(bytes32 cv, uint256 p, uint256 count, uint256 len, uint256 flags)
        private
        pure
        returns (bytes32 result)
    {
        assembly ("memory-safe") {
            function swap(x) -> y {
                x := or(shl(8, and(x, 0x00ff00ff)), and(shr(8, x), 0x00ff00ff))
                y := or(shl(16, and(x, 0xffff)), shr(16, x))
            }
            function r(x, n) -> v {
                v := and(or(shr(n, x), shl(sub(32, n), x)), 0xffffffff)
            }
            function mix(a, b, c, d, x, y) {
                let va := and(add(add(mload(a), mload(b)), x), 0xffffffff)
                let vd := r(xor(mload(d), va), 16)
                let vc := and(add(mload(c), vd), 0xffffffff)
                let vb := r(xor(mload(b), vc), 12)
                va := and(add(add(va, vb), y), 0xffffffff)
                vd := r(xor(vd, va), 8)
                vc := and(add(vc, vd), 0xffffffff)
                vb := r(xor(vb, vc), 7)
                mstore(a, va)
                mstore(b, vb)
                mstore(c, vc)
                mstore(d, vd)
            }
            function msgword(msgs, order, i) -> x {
                x := mload(add(msgs, shl(5, byte(i, order))))
            }
            let s := mload(64)
            let msgs := add(s, 512)
            for { let j := 0 } lt(j, 8) { j := add(j, 1) } {
                mstore(add(s, shl(5, j)), swap(shr(sub(224, shl(5, j)), cv)))
            }
            mstore(add(s, 256), 0x6a09e667)
            mstore(add(s, 288), 0xbb67ae85)
            mstore(add(s, 320), 0x3c6ef372)
            mstore(add(s, 352), 0xa54ff53a)
            mstore(add(s, 384), and(count, 0xffffffff))
            mstore(add(s, 416), shr(32, count))
            mstore(add(s, 448), len)
            mstore(add(s, 480), flags)
            for { let j := 0 } lt(j, 16) { j := add(j, 1) } {
                let index := shl(2, j)
                let word := mload(add(p, and(index, 32)))
                mstore(add(msgs, shl(5, j)), swap(shr(sub(224, shl(3, and(index, 31))), word)))
            }
            for { let i := 0 } lt(i, 7) { i := add(i, 1) } {
                let order
                switch i
                case 0 { order := shl(128, 0x000102030405060708090a0b0c0d0e0f) }
                case 1 { order := shl(128, 0x0206030a0700040d010b0c05090e0f08) }
                case 2 { order := shl(128, 0x03040a0c0d02070e060509000b0f0801) }
                case 3 { order := shl(128, 0x0a070c090e030d0f04000b0205080106) }
                case 4 { order := shl(128, 0x0c0d090b0f0a0e080702050300010604) }
                case 5 { order := shl(128, 0x090e0b05080c0f010d03000a02060407) }
                default { order := shl(128, 0x0b0f0500010908060e0a020c0304070d) }
                mix(s, add(s, 128), add(s, 256), add(s, 384), msgword(msgs, order, 0), msgword(msgs, order, 1))
                mix(add(s, 32), add(s, 160), add(s, 288), add(s, 416), msgword(msgs, order, 2), msgword(msgs, order, 3))
                mix(add(s, 64), add(s, 192), add(s, 320), add(s, 448), msgword(msgs, order, 4), msgword(msgs, order, 5))
                mix(add(s, 96), add(s, 224), add(s, 352), add(s, 480), msgword(msgs, order, 6), msgword(msgs, order, 7))
                mix(s, add(s, 160), add(s, 320), add(s, 480), msgword(msgs, order, 8), msgword(msgs, order, 9))
                mix(
                    add(s, 32),
                    add(s, 192),
                    add(s, 352),
                    add(s, 384),
                    msgword(msgs, order, 10),
                    msgword(msgs, order, 11)
                )
                mix(
                    add(s, 64),
                    add(s, 224),
                    add(s, 256),
                    add(s, 416),
                    msgword(msgs, order, 12),
                    msgword(msgs, order, 13)
                )
                mix(
                    add(s, 96),
                    add(s, 128),
                    add(s, 288),
                    add(s, 448),
                    msgword(msgs, order, 14),
                    msgword(msgs, order, 15)
                )
            }
            result := 0
            for { let j := 0 } lt(j, 8) { j := add(j, 1) } {
                let w := add(s, shl(5, j))
                result := or(shl(32, result), swap(xor(mload(w), mload(add(w, 256)))))
            }
        }
    }
}

/// Exposes the unkeyed digest at arbitrary message lengths for comparison to the official vectors.
contract Blake3Digest {
    fallback(bytes calldata input) external returns (bytes memory) {
        return abi.encode(Blake3.digest(input));
    }
}

/// Identical raw input/output layout to the 64-byte and 1088-byte cases in Poseidon1KB16.
abstract contract Path {
    function digest(bytes memory input) internal pure virtual returns (bytes32);

    fallback(bytes calldata data) external returns (bytes memory) {
        if (data.length == 64) return abi.encode(digest(data));
        require(data.length == 1088);
        (bytes32 node, uint256 pos, bytes32[32] memory siblings) = abi.decode(data, (bytes32, uint256, bytes32[32]));
        bytes32[32] memory nodes;
        for (uint256 i; i < 32; ++i) {
            bytes32 sibling = siblings[i];
            node = (pos >> i) & 1 == 0 ? digest(abi.encode(node, sibling)) : digest(abi.encode(sibling, node));
            nodes[i] = node;
        }
        return abi.encode(nodes);
    }
}

contract Blake3Path is Path {
    function digest(bytes memory input) internal pure override returns (bytes32) {
        return Blake3.digest(input);
    }
}

contract KeccakPath is Path {
    function digest(bytes memory input) internal pure override returns (bytes32) {
        return keccak256(input);
    }
}
