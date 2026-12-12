// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { IntentAdapter, Intent } from "../../../src/contracts/seal/adapters/IntentAdapter.sol";
import { IIntentSolver, IntentFill } from "../../../src/contracts/seal/routing/IIntentSolver.sol";
import { MockERC20 } from "./MockERC20.sol";

/// An AMM stand-in: swaps at a fixed rate `num / den` from its own inventory.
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

/// A solver with no capital: in the callback it sells what it received on the DEX and approves
/// the adapter for what it owes; it keeps the difference.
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
            IntentFill calldata f = fills[i];
            MockERC20(f.sellToken).approve(address(dex), f.sellAmount);
            dex.swap(f.sellToken, f.buyToken, f.sellAmount);
            MockERC20(f.buyToken).approve(address(adapter), f.buyAmount);
        }
    }
}
