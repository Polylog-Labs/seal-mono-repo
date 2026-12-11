// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

/// One intent inside a fill, as the solver sees it. Token 0 is ETH.
/// @param id The intent hash (`IntentAdapter.intentHash`).
/// @param sellToken Token already paid to the solver for this intent.
/// @param sellAmount Amount of `sellToken` already paid to the solver.
/// @param buyToken Token the solver owes for this intent.
/// @param buyAmount What the adapter takes from the solver: the owner's credit plus the fill fee.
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
    /// Called once per fill, after every `sellAmount` was paid to the solver and before any
    /// `buyAmount` is taken. On return the solver must hold each ERC-20 `buyAmount` and have
    /// approved the adapter; ETH is owed by sending it to the adapter (or with `fill`'s value).
    function intentCallback(IntentFill[] calldata fills, bytes calldata data) external;
}
