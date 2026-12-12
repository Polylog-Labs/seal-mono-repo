// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { Intent } from "../../../src/contracts/seal/adapters/IntentAdapter.sol";
import { IntentFill } from "../../../src/contracts/seal/routing/IIntentSolver.sol";
import { SealRouteSolver, RouteCall } from "../../../src/contracts/seal/routing/SealRouteSolver.sol";
import { MockERC20 } from "./MockERC20.sol";

/// Uniswap V3 SwapRouter02's `exactInputSingle` (no deadline field), as the route solver's
/// steps call it on mainnet (test/SealRouteSolverFork.t.sol) and on the mock below.
interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params)
        external
        payable
        returns (uint256 amountOut);
}

/// A SwapRouter02 stand-in: swaps at a fixed rate per (tokenIn, tokenOut) from its own inventory,
/// pulling exactly `amountIn` with the allowance the route step grants. Nothing is minted, so
/// every token is conserved across a fill. It can also misbehave on request.
contract MockSwapRouter is ISwapRouter02 {
    enum Mode {
        HONEST,
        PULL_MORE,
        REENTER_FILL,
        CALL_CALLBACK
    }

    mapping(address => mapping(address => uint256[2])) public rate;
    Mode public mode;
    uint256 public calls;
    uint256 public allowanceSeen;

    function setRate(address tokenIn, address tokenOut, uint256 num, uint256 den) external {
        rate[tokenIn][tokenOut] = [num, den];
    }

    function setMode(Mode m) external {
        mode = m;
    }

    function quote(address tokenIn, address tokenOut, uint256 amountIn)
        public
        view
        returns (uint256)
    {
        uint256[2] memory r = rate[tokenIn][tokenOut];
        return amountIn * r[0] / r[1];
    }

    function exactInputSingle(ExactInputSingleParams calldata p)
        external
        payable
        returns (uint256 out)
    {
        ++calls;
        allowanceSeen = MockERC20(p.tokenIn).allowance(msg.sender, address(this));
        if (mode == Mode.REENTER_FILL) {
            SealRouteSolver(payable(msg.sender)).fill(new Intent[](0), new RouteCall[](0));
        } else if (mode == Mode.CALL_CALLBACK) {
            SealRouteSolver(payable(msg.sender))
                .intentCallback(new IntentFill[](0), abi.encode(new RouteCall[](0)));
        }
        uint256 pull = mode == Mode.PULL_MORE ? p.amountIn + 1 : p.amountIn;
        require(MockERC20(p.tokenIn).transferFrom(msg.sender, address(this), pull), "in");
        out = quote(p.tokenIn, p.tokenOut, p.amountIn);
        require(out >= p.amountOutMinimum, "Too little received");
        require(MockERC20(p.tokenOut).transfer(p.recipient, out), "out");
    }

    /// A call without a selector, which the solver must not refuse.
    fallback() external {
        ++calls;
    }
}
