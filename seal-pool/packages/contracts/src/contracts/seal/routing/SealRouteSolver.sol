// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

/*
                                                         @@@
                                                 @@@@@@@@@@@@@@@@@@@
                                             @@@@@%+-:.........-=#@@@@@
                                          @@@@@+....................*@@@@
                                        @@@@#......$$$$......$$$$.....=@@@@
                                       @@@#.......$$$$$......$$$$$......*@@@
                                      @@@:.........$$$$.......$$$$.......:@@@
                                     @@%............................@.....=@@@
                                    @@%....................@........@......+@@
                                   @@@.........@...........@@.......@.......%@@
                                   @@=.........@@..........@@@.....@@.......-@@@
                                  @@@...........@@@@......@@.@@@@@@@.........#@@
                                  @@%.:--..........@@@@@@@@..................=@@
                                  @@%.---:...................................-@@@
                                  @@@.:--....................................-@@@
                                  @@@-...................................+#%%%@@@
                                   @@*.......................-+***#**++@@#=:::-=#@@@@
                                   @@@..................:+@@@@%%%##%%%@@:.........:#@@@
                                   @@@-..............:*@@%************%@=............%@@
  @@@@@                            @@@.............:@@@****************#@@*:..........+@@
@@@%*%@@@@     @@@@@@@@@           @@=............@@%***********+--*******%@@+.........*@@
@@-.....=@@@@@@@-....-@@         @@@+..:-.......-@@************=.-.-********%@#........:@@
@@-.......*@@#........@@@       @@@-.:---:.....-@@************:..-..:+********@@+.......%@
@@*........**........=@@      @@@*...----.....:@@************:...-....+********#@@%+:.:%@@
 @@#................+@@@    @@@%:.....:.......#@#**********+.....-.....+********+*#%@@@@@
  @@@+............*@@@    @@@@-...:--........:@@**********=......-......=***********%@@
    @@@+........-@@@    @@@@=...:----:.......:@%*********=.....=+**+:....=**********#@@
      @@%.......*@@   @@@@=....:-----...:-...-@%********-.=++*********++=.-**********@@
       @@-.......*@@@@@#:...::..---....:--...:@%*******+=-+*************+=+********+*@@
       @@#................---:..........:....:@@*********+..:-+******=:..+*********+#@@
        @@+..........:--:.....---...........+@@@%#*******++:....-+-....:+***********%@@
         @@-........----.....:-:................-*@@%***++**-....-....=************#@@@
         @@@=.......................................+@@#*+***+...-...+***********+*@@@
          @@@+........................................-@@******:.-.:**************@@@
            @@%:.......................#................+@%*****===*************%@@@
             @@@%-.....................%@:...............=@%******************%@@@
               @@@@#=...................%@+...............%@***************#@@@@
                  @@@@@@%*+===---===+*#%@@@@+............=@@%#****+***#%@@@@@@
                       @@@@@@@@@@@@@@@@@@  @@@@*=::.::-*@@@@@@@@@@@@@@@@@@
                                              @@@@@@@@@@@

                            SEAL POOL - Built by Polylog Labs
*/

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {TokenCalls} from "../libraries/TokenCalls.sol";
import {IIntentSolver, IntentFill} from "./IIntentSolver.sol";
import {IntentAdapter, Intent} from "../adapters/IntentAdapter.sol";

interface IERC20Allowance {
    function balanceOf(address) external view returns (uint256);
    function allowance(address, address) external view returns (uint256);
}

/// @notice A single solver call funded by the proceeds of a fill.
/// @param target The contract called.
/// @param data Calldata subject to the top-level selector filter.
/// @param token The token `target` may pull from the solver during this call, or zero for none.
/// @param allowance Maximum amount the target may pull. Must be zero exactly when token is zero.
/// @param value ETH sent with the call (for example WETH.deposit, or a router's ETH input).
struct RouteCall {
    address target;
    bytes data;
    address token;
    uint256 allowance;
    uint256 value;
}

/// @notice Use caller-specified liquidity routes to fund intent fills and return the surplus.
/// @dev Routes execute with the solver's authority. It must have no standing allowances,
/// privileged roles or retained balances. The selector filter covers only common top-level
/// calls. The adapter enforces the owner's price independently of the route.
contract SealRouteSolver is IIntentSolver {
    // ERC-20 and its common extensions.
    bytes4 private constant TRANSFER_FROM = IERC20.transferFrom.selector;
    bytes4 private constant APPROVE = IERC20.approve.selector;
    // ABI selectors are the first four bytes of the signature hash.
    // forge-lint: disable-start(unsafe-typecast)
    bytes4 private constant INCREASE_ALLOWANCE = bytes4(keccak256("increaseAllowance(address,uint256)"));
    bytes4 private constant PERMIT = bytes4(keccak256("permit(address,address,uint256,uint256,uint8,bytes32,bytes32)"));
    bytes4 private constant DAI_PERMIT =
        bytes4(keccak256("permit(address,address,uint256,uint256,bool,uint8,bytes32,bytes32)"));
    // ERC-1363.
    bytes4 private constant TRANSFER_FROM_AND_CALL = bytes4(keccak256("transferFromAndCall(address,address,uint256)"));
    bytes4 private constant TRANSFER_FROM_AND_CALL_DATA =
        bytes4(keccak256("transferFromAndCall(address,address,uint256,bytes)"));
    bytes4 private constant APPROVE_AND_CALL = bytes4(keccak256("approveAndCall(address,uint256)"));
    bytes4 private constant APPROVE_AND_CALL_DATA = bytes4(keccak256("approveAndCall(address,uint256,bytes)"));
    // Permit2's allowance transfers.
    bytes4 private constant PERMIT2_APPROVE = bytes4(keccak256("approve(address,address,uint160,uint48)"));
    bytes4 private constant PERMIT2_PERMIT =
        bytes4(keccak256("permit(address,((address,uint160,uint48,uint48),address,uint256),bytes)"));
    bytes4 private constant PERMIT2_PERMIT_BATCH =
        bytes4(keccak256("permit(address,((address,uint160,uint48,uint48)[],address,uint256),bytes)"));
    bytes4 private constant PERMIT2_TRANSFER_FROM = bytes4(keccak256("transferFrom(address,address,uint160,address)"));
    bytes4 private constant PERMIT2_TRANSFER_FROM_BATCH =
        bytes4(keccak256("transferFrom((address,address,uint160,address)[])"));
    // Permit2's signature transfers.
    bytes4 private constant PERMIT2_PERMIT_TRANSFER_FROM =
        bytes4(keccak256("permitTransferFrom(((address,uint256),uint256,uint256),(address,uint256),address,bytes)"));
    bytes4 private constant PERMIT2_PERMIT_TRANSFER_FROM_BATCH = bytes4(
        keccak256("permitTransferFrom(((address,uint256)[],uint256,uint256),(address,uint256)[],address,bytes)")
    );
    bytes4 private constant PERMIT2_PERMIT_WITNESS_TRANSFER_FROM = bytes4(
        keccak256(
            "permitWitnessTransferFrom(((address,uint256),uint256,uint256),(address,uint256),address,bytes32,string,bytes)"
        )
    );
    bytes4 private constant PERMIT2_PERMIT_WITNESS_TRANSFER_FROM_BATCH = bytes4(
        keccak256(
            "permitWitnessTransferFrom(((address,uint256)[],uint256,uint256),(address,uint256)[],address,bytes32,string,bytes)"
        )
    );
    // Common wrappers, including the Multicall3 entry points.
    bytes4 private constant MULTICALL = bytes4(keccak256("multicall(bytes[])"));
    bytes4 private constant MULTICALL_DEADLINE = bytes4(keccak256("multicall(uint256,bytes[])"));
    bytes4 private constant AGGREGATE = bytes4(keccak256("aggregate((address,bytes)[])"));
    bytes4 private constant TRY_AGGREGATE = bytes4(keccak256("tryAggregate(bool,(address,bytes)[])"));
    bytes4 private constant BLOCK_AND_AGGREGATE = bytes4(keccak256("blockAndAggregate((address,bytes)[])"));
    bytes4 private constant TRY_BLOCK_AND_AGGREGATE = bytes4(keccak256("tryBlockAndAggregate(bool,(address,bytes)[])"));
    bytes4 private constant AGGREGATE3 = bytes4(keccak256("aggregate3((address,bool,bytes)[])"));
    bytes4 private constant AGGREGATE3_VALUE = bytes4(keccak256("aggregate3Value((address,bool,uint256,bytes)[])"));
    // forge-lint: disable-end(unsafe-typecast)

    /// The intent adapter this solver fills through.
    IntentAdapter public immutable adapter;
    /// Held exactly while this contract's own `fill` is in progress.
    bool private transient locked;

    error NoCode();
    error Reentrancy();
    /// `intentCallback` was not called by the adapter during this contract's own fill.
    error Unauthorized();
    /// Route step `step` calls `selector`, which `refuses` names.
    error RefusedSelector(uint256 step, bytes4 selector);
    /// Route step `step` names a token without an allowance, or an allowance without a token.
    error InvalidAllowance(uint256 step);
    /// Route step `step` reverted with `reason`.
    error RouteFailed(uint256 step, bytes reason);
    error TokenCallFailed();
    error EthTransferFailed();

    constructor(IntentAdapter adapter_) {
        if (address(adapter_).code.length == 0) revert NoCode();
        adapter = adapter_;
    }

    /// Sold ETH from the adapter, its refund, and ETH a route step unwraps.
    receive() external payable {}

    /// @notice Run the route between sales and collection, returning the remaining tokens and ETH to the caller.
    /// @dev The caller may provide extra ETH with the fill.
    function fill(
        Intent[] calldata intents,
        RouteCall[] calldata route
    ) external payable returns (IntentFill[] memory fills) {
        if (locked) revert Reentrancy();
        locked = true;
        // ABI encoding ensures a nonempty callback payload even for an empty route.
        // The lock stays set through the adapter callback and the final refunds.
        // forge-lint: disable-next-line
        fills = adapter.fill(intents, abi.encode(route));
        for (uint256 i = 0; i < fills.length; ++i) {
            address buyToken = fills[i].buyToken;
            if (buyToken != address(0)) _approve(buyToken, address(adapter), 0);
            _payCaller(buyToken);
            _payCaller(fills[i].sellToken);
        }
        _payCaller(address(0));
        locked = false;
    }

    /// @notice Run the route and fund all buy legs during an adapter callback.
    function intentCallback(IntentFill[] calldata fills, bytes calldata data) external {
        if (msg.sender != address(adapter) || !locked) revert Unauthorized();
        RouteCall[] memory route = abi.decode(data, (RouteCall[]));
        for (uint256 i = 0; i < route.length; ++i) {
            _executeStep(i, route[i]);
        }
        _fundBuys(fills);
    }

    function _fundBuys(IntentFill[] calldata fills) private {
        // Accumulate repeated buy tokens in the adapter allowance. The outer fill clears it.
        uint256 ethDue = 0;
        for (uint256 i = 0; i < fills.length; ++i) {
            address token = fills[i].buyToken;
            if (token == address(0)) {
                ethDue += fills[i].buyAmount;
            } else {
                // Each buy leg adds to the allowance already granted for this token.
                // forge-lint: disable-next-line
                uint256 allowance = IERC20Allowance(token).allowance(address(this), address(adapter));
                _approve(token, address(adapter), allowance + fills[i].buyAmount);
            }
        }
        if (ethDue != 0) _sendEth(address(adapter), ethDue);
    }

    /// @notice Whether the route filter rejects this top-level selector (SPEC §4.10).
    function refuses(bytes4 selector) public pure returns (bool) {
        return selector == TRANSFER_FROM || selector == APPROVE || selector == INCREASE_ALLOWANCE || selector == PERMIT
            || selector == DAI_PERMIT || selector == TRANSFER_FROM_AND_CALL || selector == TRANSFER_FROM_AND_CALL_DATA
            || selector == APPROVE_AND_CALL || selector == APPROVE_AND_CALL_DATA || selector == PERMIT2_APPROVE
            || selector == PERMIT2_PERMIT || selector == PERMIT2_PERMIT_BATCH || selector == PERMIT2_TRANSFER_FROM
            || selector == PERMIT2_TRANSFER_FROM_BATCH || selector == PERMIT2_PERMIT_TRANSFER_FROM
            || selector == PERMIT2_PERMIT_TRANSFER_FROM_BATCH || selector == PERMIT2_PERMIT_WITNESS_TRANSFER_FROM
            || selector == PERMIT2_PERMIT_WITNESS_TRANSFER_FROM_BATCH || selector == MULTICALL
            || selector == MULTICALL_DEADLINE || selector == AGGREGATE || selector == TRY_AGGREGATE
            || selector == BLOCK_AND_AGGREGATE || selector == TRY_BLOCK_AND_AGGREGATE || selector == AGGREGATE3
            || selector == AGGREGATE3_VALUE;
    }

    /// Grant an exact allowance only for the duration of the validated call.
    // The caller supplies and funds the route. A rejected or failed step must unwind the entire fill.
    function _executeStep(uint256 index, RouteCall memory step) private {
        if (step.data.length >= 4) {
            // Only the selector is relevant here. The length check covers all four bytes.
            // forge-lint: disable-next-line(unsafe-typecast)
            bytes4 selector = bytes4(step.data);
            // forge-lint: disable-next-line
            if (refuses(selector)) revert RefusedSelector(index, selector);
        }
        bool usesAllowance = step.token != address(0);
        // forge-lint: disable-next-line
        if (usesAllowance != (step.allowance != 0)) revert InvalidAllowance(index);
        if (usesAllowance) _approve(step.token, step.target, step.allowance);
        // forge-lint: disable-next-line
        (bool success, bytes memory reason) = step.target.call{value: step.value}(step.data);
        // forge-lint: disable-next-line
        if (!success) revert RouteFailed(index, reason);
        if (usesAllowance) _approve(step.token, step.target, 0);
    }

    /// Return the entire remaining token or ETH balance to the caller.
    function _payCaller(address token) private {
        if (token == address(0)) {
            uint256 ethBalance = address(this).balance;
            if (ethBalance != 0) _sendEth(msg.sender, ethBalance);
        } else {
            // Refund every residual token to the caller or revert the route.
            // forge-lint: disable-next-line
            uint256 amount = IERC20Allowance(token).balanceOf(address(this));
            // forge-lint: disable-next-line
            if (amount != 0 && !TokenCalls.transfer(token, msg.sender, amount)) revert TokenCallFailed();
        }
    }

    // During a locked fill ETH goes only to the adapter or back to the caller. Both payments must succeed.
    function _sendEth(address to, uint256 amount) private {
        // forge-lint: disable-next-line
        (bool success,) = to.call{value: amount}("");
        // forge-lint: disable-next-line
        if (!success) revert EthTransferFailed();
    }

    function _approve(address token, address spender, uint256 amount) private {
        // A failed allowance change invalidates the route, including earlier steps.
        // forge-lint: disable-next-line
        if (!TokenCalls.approve(token, spender, amount)) revert TokenCallFailed();
    }
}
