// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { NUM_QUERIES } from "../../src/contracts/seal/verifiers/generated/RootTransact16P100Constants.sol";

/// The relayer's packing of a root path opening for `BatchSettlement.authenticateCompact`:
/// 3-byte mask, roots, 3-byte query indices, then each column whole or as its one repeated
/// digest, then the rest unchanged.
library CompactPaths {
    function compact(bytes memory opening, bool isFri) internal pure returns (bytes memory out) {
        uint256 roots = isFri ? 256 : 96;
        uint256 columns = isFri ? 8 : 24;
        uint256 column = 32 * NUM_QUERIES;
        uint256 mask;
        bytes memory body;
        for (uint256 q; q < NUM_QUERIES; ++q) {
            uint256 at = roots + 32 * q;
            body = bytes.concat(body, opening[at + 29], opening[at + 30], opening[at + 31]);
        }
        uint256 start = roots + column;
        for (uint256 c; c < columns; ++c) {
            uint256 at = start + c * column;
            bool repeated = true;
            for (uint256 i = 32; i < column && repeated; ++i) {
                repeated = opening[at + i] == opening[at + i % 32];
            }
            uint256 len = repeated ? 32 : column;
            if (repeated) mask |= 1 << c;
            bytes memory piece = new bytes(len);
            for (uint256 i; i < len; ++i) {
                piece[i] = opening[at + i];
            }
            body = bytes.concat(body, piece);
        }
        uint256 end = start + columns * column;
        bytes memory head = new bytes(roots);
        for (uint256 i; i < roots; ++i) {
            head[i] = opening[i];
        }
        bytes memory tail = new bytes(opening.length - end);
        for (uint256 i; i < tail.length; ++i) {
            tail[i] = opening[end + i];
        }
        out = bytes.concat(bytes3(uint24(mask)), head, body, tail);
    }
}
