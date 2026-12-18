// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

/// @dev A position packs the token address below the mode. SealPool validates enabled modes.
library Position {
    uint256 internal constant IDLE = 0;
    uint256 internal constant AAVE = 1;
    uint256 private constant MODE_SHIFT = 160;

    function encode(address asset, uint256 assetMode) internal pure returns (uint256) {
        return uint256(uint160(asset)) | (assetMode << MODE_SHIFT);
    }

    function token(uint256 id) internal pure returns (address) {
        // The low 160 bits are the entire token address.
        // forge-lint: disable-next-line(unsafe-typecast)
        return address(uint160(id));
    }

    function mode(uint256 id) internal pure returns (uint256) {
        // Keep every high bit so invalid modes cannot alias a valid position.
        return id >> MODE_SHIFT;
    }

    /// Flip only the idle/Aave bit. Preserve higher bits for validation by the pool.
    function otherMode(uint256 id) internal pure returns (uint256) {
        return id ^ (AAVE << MODE_SHIFT);
    }
}
