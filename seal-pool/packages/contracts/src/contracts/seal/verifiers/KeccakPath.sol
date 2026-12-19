// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Ethereum Keccak-256 over two raw 32-byte nodes. For a path,
/// return all parents in order so the pool can update its frontier.
contract KeccakPath {
    fallback(bytes calldata data) external returns (bytes memory) {
        if (data.length == 64) return abi.encode(keccak256(data));
        require(data.length == 1088);
        (bytes32 node, uint256 pos, bytes32[32] memory siblings) =
            abi.decode(data, (bytes32, uint256, bytes32[32]));
        bytes32[32] memory nodes;
        for (uint256 i; i < 32; ++i) {
            bytes32 sibling = siblings[i];
            node = (pos >> i) & 1 == 0 ? keccak256(abi.encode(node, sibling)) : keccak256(abi.encode(sibling, node));
            nodes[i] = node;
        }
        return abi.encode(nodes);
    }
}
