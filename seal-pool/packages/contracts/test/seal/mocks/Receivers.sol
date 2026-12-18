// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { SealPool } from "../../../src/contracts/seal/pool/SealPool.sol";

/// @dev Reject ETH until opened, then claim any deferred payments.
contract RevertingReceiver {
    bool public open;

    function setOpen(bool o) external {
        open = o;
    }

    function claimFrom(SealPool pool) external {
        pool.claim();
    }

    receive() external payable {
        require(open, "closed");
    }
}

/// Tries to reenter the pool when paid and records the revert selector.
contract ReentrantReceiver {
    SealPool public immutable pool;
    bytes4 public reason;

    constructor(SealPool pool_) {
        pool = pool_;
    }

    receive() external payable {
        try pool.claim() { }
        catch (bytes memory reasonData) {
            // forge-lint: disable-next-line(unsafe-typecast)
            reason = bytes4(reasonData);
        }
    }
}
