// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

/// @dev Fixed local valuation for exercising the Rust runtime's actual fee checks.
contract LocalRelayPriceFeed {
    // The public getter matches the oracle interface.
    // forge-lint: disable-next-line(screaming-snake-case-const)
    uint8 public constant decimals = 8;
    int256 private immutable price;

    constructor(int256 price_) {
        require((block.chainid == 31_337 || block.chainid == 31_338) && price_ > 0, "Local chain required");
        price = price_;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, price, block.timestamp, block.timestamp, 1);
    }
}
