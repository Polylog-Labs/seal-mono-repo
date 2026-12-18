// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { IntentAdapter, Intent } from "../../../src/contracts/seal/adapters/IntentAdapter.sol";
import { IIntentSolver, IntentFill } from "../../../src/contracts/seal/routing/IIntentSolver.sol";
import { MockERC20 } from "./MockERC20.sol";

/// @dev Exchange inventory at a fixed rate of num / den.
contract MockDex {
    uint256 public immutable num;
    uint256 public immutable den;

    constructor(uint256 num_, uint256 den_) {
        num = num_;
        den = den_;
    }

    function swap(address tokenIn, address tokenOut, uint256 amountIn)
        external
        returns (uint256 out)
    {
        require(MockERC20(tokenIn).transferFrom(msg.sender, address(this), amountIn), "in");
        out = amountIn * num / den;
        require(MockERC20(tokenOut).transfer(msg.sender, out), "out");
    }
}

/// @dev Fund the buy leg from the sell proceeds and retain the surplus.
contract CallbackSolver is IIntentSolver {
    IntentAdapter public immutable adapter;
    MockDex public immutable dex;

    constructor(IntentAdapter adapter_, MockDex dex_) {
        adapter = adapter_;
        dex = dex_;
    }

    function run(Intent[] calldata intents) external {
        adapter.fill(intents, hex"01");
    }

    function intentCallback(IntentFill[] calldata fills, bytes calldata) external {
        require(msg.sender == address(adapter), "adapter");
        for (uint256 i = 0; i < fills.length; ++i) {
            IntentFill calldata fill = fills[i];
            MockERC20(fill.sellToken).approve(address(dex), fill.sellAmount);
            dex.swap(fill.sellToken, fill.buyToken, fill.sellAmount);
            MockERC20(fill.buyToken).approve(address(adapter), fill.buyAmount);
        }
    }
}
