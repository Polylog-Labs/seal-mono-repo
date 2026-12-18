// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

/// @dev The exact creation bytes are part of the CREATE2 address commitment.
library MinimalProxy {
    // The ERC-1167 runtime copies calldata, pushes the implementation, delegates and returns or reverts.
    bytes10 private constant RUNTIME_PREFIX = hex"363d3d373d3d3d363d73";
    bytes15 private constant RUNTIME_SUFFIX = hex"5af43d82803e903d91602b57fd5bf3";
    uint256 internal constant RUNTIME_LENGTH = 45;

    // Both constructors copy the runtime from byte 10. The fixed loader returns 45 bytes.
    bytes10 private constant FIXED_LOADER = hex"3d602d80600a3d3981f3";
    bytes1 private constant PUSH2 = hex"61";
    bytes7 private constant VARIABLE_LOADER = hex"3d81600a3d39f3";

    function initCode(address implementation) internal pure returns (bytes memory) {
        return abi.encodePacked(FIXED_LOADER, RUNTIME_PREFIX, implementation, RUNTIME_SUFFIX);
    }

    /// OpenZeppelin's immutable-argument layout appends the arguments after the runtime.
    /// The factory passes the six static ABI words of DepositTerms (192 bytes).
    function initCodeWithArgs(address implementation, bytes memory args) internal pure returns (bytes memory) {
        // forge-lint: disable-next-line(unsafe-typecast)
        uint16 length = uint16(RUNTIME_LENGTH + args.length);
        return abi.encodePacked(PUSH2, length, VARIABLE_LOADER, RUNTIME_PREFIX, implementation, RUNTIME_SUFFIX, args);
    }

    /// Return zero on failure so the caller can preserve its own deployment error.
    function deploy(bytes memory code, bytes32 salt) internal returns (address instance) {
        assembly ("memory-safe") {
            instance := create2(0, add(code, 32), mload(code), salt)
        }
    }
}
