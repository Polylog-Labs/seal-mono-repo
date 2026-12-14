// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {Blake3, Path} from "../../seal-pool/packages/contracts/src/contracts/seal/verifiers/Blake3Path.sol";

/// Exposes the unkeyed digest at arbitrary message lengths for comparison to the official vectors.
contract Blake3Digest {
    fallback(bytes calldata input) external returns (bytes memory) {
        return abi.encode(Blake3.digest(input));
    }
}

contract KeccakPath is Path {
    function digest(bytes memory input) internal pure override returns (bytes32) {
        return keccak256(input);
    }
}
