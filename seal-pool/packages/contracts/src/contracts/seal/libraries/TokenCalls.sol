// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

/// @dev Optional-return ERC-20 calls. Callers retain their own errors and balance checks.
library TokenCalls {
    function transfer(address token, address recipient, uint256 amount) internal returns (bool) {
        return _call(token, abi.encodeCall(IERC20.transfer, (recipient, amount)));
    }

    function transferFrom(address token, address owner, address recipient, uint256 amount) internal returns (bool) {
        return _call(token, abi.encodeCall(IERC20.transferFrom, (owner, recipient, amount)));
    }

    function approve(address token, address spender, uint256 amount) internal returns (bool) {
        bytes memory approval = abi.encodeCall(IERC20.approve, (spender, amount));
        if (_call(token, approval)) return true;
        // Some tokens require clearing a nonzero allowance before replacing it.
        return _call(token, abi.encodeCall(IERC20.approve, (spender, 0))) && _call(token, approval);
    }

    function _call(address token, bytes memory data) private returns (bool) {
        // Batch callers check each transfer or approval before continuing.
        // forge-lint: disable-next-line
        (bool success, bytes memory result) = token.call(data);
        if (!success) return false;
        if (result.length == 0) return token.code.length != 0;
        return result.length == 32 && abi.decode(result, (uint256)) == 1;
    }
}
