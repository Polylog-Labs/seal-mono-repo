// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@oz/utils/Address.sol";
import {ReentrancyGuard} from "@oz/utils/ReentrancyGuard.sol";
import {MarginTypes} from "./MarginTypes.sol";
import {SealPoolMarginAdapter} from "./SealPoolMarginAdapter.sol";
import {SealPublicMarginAdapter} from "./SealPublicMarginAdapter.sol";

interface IMarginUSDC is IERC20 {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

/// @notice Pay for a new position in USDC, independently of its funding asset.
/// @dev The controller signs the opening for this contract alone. The payer
/// signs an exact USDC amount for one executor and the complete adapter call.
/// The opening and payment always succeed or revert together.
contract SealMarginSponsor is ReentrancyGuard {
    using SafeERC20 for IERC20;

    IMarginUSDC public immutable USDC;
    address public immutable WALLET_ADAPTER;
    address public immutable POOL_ADAPTER;

    error InvalidSponsorDependency();
    error InvalidOpening();

    event Sponsored(address indexed account, address indexed payer, address indexed executor, uint256 fee);

    // Each dependency must have code, which excludes the zero address.
    // forge-lint: disable-next-line
    constructor(address usdc, address walletAdapter, address poolAdapter) {
        if (
            usdc.code.length == 0 || walletAdapter.code.length == 0 || poolAdapter.code.length == 0
                || walletAdapter == poolAdapter || usdc == walletAdapter || usdc == poolAdapter
        ) {
            revert InvalidSponsorDependency();
        }
        USDC = IMarginUSDC(usdc);
        WALLET_ADAPTER = walletAdapter;
        POOL_ADAPTER = poolAdapter;
    }

    /// @notice The adapter signature and any SEAL spend are already part of `opening`.
    /// @dev USDC binds chain and token in its EIP-712 domain, and recipient,
    /// payer, value and deadline in ReceiveWithAuthorization. Only this contract
    /// can consume the authorization. No allowance or generic call target.
    function open(
        bytes calldata opening,
        address payer,
        uint256 fee,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant {
        if (opening.length < 4 || payer == address(0) || fee == 0) revert InvalidOpening();
        bytes4 selector = bytes4(opening[:4]);
        address adapter;
        if (selector == SealPublicMarginAdapter.execute.selector) adapter = WALLET_ADAPTER;
        else if (selector == SealPoolMarginAdapter.fund.selector) adapter = POOL_ADAPTER;
        else revert InvalidOpening();
        // The fixed-size Action is the first argument to both approved methods.
        MarginTypes.Action memory a = abi.decode(opening[4:], (MarginTypes.Action));
        if (!MarginTypes.opens(a.operation) || a.nonce != 0 || a.relayer != address(this) || a.relayerFee != 0) {
            revert InvalidOpening();
        }
        bytes32 nonce = keccak256(abi.encode(msg.sender, keccak256(opening)));
        // The entry lock is set before this call and held until the executor is paid.
        // forge-lint: disable-next-line
        USDC.receiveWithAuthorization(payer, address(this), fee, 0, a.deadline, nonce, v, r, s);
        Address.functionCall(adapter, opening);
        IERC20(address(USDC)).safeTransfer(msg.sender, fee);
        // Report the payment after the opening and the transfer succeed, under the same lock.
        // forge-lint: disable-next-line
        emit Sponsored(a.account, payer, msg.sender, fee);
    }
}
