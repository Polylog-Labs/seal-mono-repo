// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { NUM_QUERIES } from "../../src/contracts/seal/verifiers/generated/RootTransact16P100Constants.sol";

/// @dev Reproduce the relayer's compact path encoding. The mask marks constant columns,
/// each represented by its first digest. The suffix is copied verbatim.
library CompactPaths {
    function compact(bytes memory opening, bool isFri) internal pure returns (bytes memory out) {
        uint256 rootBytes = isFri ? 256 : 96;
        uint256 columns = isFri ? 8 : 24;
        uint256 columnBytes = 32 * NUM_QUERIES;
        uint256 mask;
        bytes memory body;
        for (uint256 query; query < NUM_QUERIES; ++query) {
            uint256 offset = rootBytes + 32 * query;
            body = bytes.concat(body, opening[offset + 29], opening[offset + 30], opening[offset + 31]);
        }
        uint256 start = rootBytes + columnBytes;
        for (uint256 column; column < columns; ++column) {
            uint256 offset = start + column * columnBytes;
            bool repeated = true;
            for (uint256 i = 32; i < columnBytes && repeated; ++i) {
                repeated = opening[offset + i] == opening[offset + i % 32];
            }
            uint256 length = repeated ? 32 : columnBytes;
            if (repeated) mask |= uint256(1) << column;
            bytes memory piece = new bytes(length);
            for (uint256 i; i < length; ++i) {
                piece[i] = opening[offset + i];
            }
            body = bytes.concat(body, piece);
        }
        uint256 end = start + columns * columnBytes;
        bytes memory head = new bytes(rootBytes);
        for (uint256 i; i < rootBytes; ++i) {
            head[i] = opening[i];
        }
        bytes memory tail = new bytes(opening.length - end);
        for (uint256 i; i < tail.length; ++i) {
            tail[i] = opening[end + i];
        }
        // At most 24 columns can set bits in the three-byte mask.
        // forge-lint: disable-next-line(unsafe-typecast)
        out = bytes.concat(bytes3(uint24(mask)), head, body, tail);
    }
}
