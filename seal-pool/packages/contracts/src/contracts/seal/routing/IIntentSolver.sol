// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

/// @notice Sale proceeds and payment due for a single filled order. Address zero denotes ETH.
/// @param id The intent hash (`IntentAdapter.intentHash`).
/// @param sellToken Token already paid to the solver for this intent.
/// @param sellAmount Amount of `sellToken` already paid to the solver.
/// @param buyToken Token the solver owes for this intent.
/// @param buyAmount Total solver payment, including the fill fee.
/// @param credit The part of `buyAmount` deposited to the owner's note.
struct IntentFill {
    bytes32 id;
    address sellToken;
    uint256 sellAmount;
    address buyToken;
    uint256 buyAmount;
    uint256 credit;
}

/// Optional callback for solvers that source the buy tokens with the sell tokens just received.
interface IIntentSolver {
    /// @notice Called after all sales and before the adapter collects any buy tokens.
    /// @dev On return, the solver must have approved the adapter for each ERC-20 amount
    /// and supplied the ETH payments through the callback or the initial fill.
    function intentCallback(IntentFill[] calldata fills, bytes calldata data) external;
}
