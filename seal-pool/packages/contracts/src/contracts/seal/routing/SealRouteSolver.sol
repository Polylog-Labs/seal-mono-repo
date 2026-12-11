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

import {IIntentSolver, IntentFill} from "./IIntentSolver.sol";
import {IntentAdapter, Intent} from "../adapters/IntentAdapter.sol";

interface IERC20Allowance {
    function balanceOf(address) external view returns (uint256);
    function allowance(address, address) external view returns (uint256);
}

/// One step of a route: a call the solver makes with the tokens a fill delivered.
/// @param target The contract called.
/// @param data The call's calldata; its selector must not be one `SealRouteSolver.refuses` names.
/// @param token The token `target` may pull from the solver during this call, or zero for none.
/// @param allowance The most of `token` that `target` may pull during this call; zero exactly
/// when `token` is.
/// @param value ETH sent with the call (for example WETH.deposit, or a router's ETH input).
struct RouteCall {
    address target;
    bytes data;
    address token;
    uint256 allowance;
    uint256 value;
}

/// @title A reference solver that fills intents through any liquidity source without capital
/// @notice Anyone may use it: who fills an intent does not matter to its owner. The caller picks
/// the route off chain as a list of calls (for example Uniswap V3 `exactInputSingle` swaps).
/// During a fill the adapter pays this contract the sold tokens, the route runs, and the adapter
/// takes what the auction requires. Whatever is left of the sold and bought tokens (and any ETH)
/// is the caller's margin and is paid to the caller in the same transaction.
///
/// Routes execute with this contract's authority. Keep its address free of standing allowances
/// (incoming and outgoing), balances and privileged roles. Never send it tokens, approve it or
/// grant it a privileged role. Balances left here can go to a later filler. The adapter enforces
/// the intent owner's floor.
///
/// The solver resets its per-step and adapter allowances after use. The top-level selector filter
/// refuses common approval, transfer and multicall methods. It is non-exhaustive.
contract SealRouteSolver is IIntentSolver {
    // ERC-20 and its common extensions.
    bytes4 private constant TRANSFER_FROM = 0x23b872dd; // transferFrom(address,address,uint256)
    bytes4 private constant APPROVE = 0x095ea7b3; // approve(address,uint256)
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

    /// @notice Fill `intents`, running `route` between receiving the sold tokens and paying for
    /// them. What remains of each fill's sold and bought tokens, and all ETH, goes to the caller.
    /// `msg.value`, if any, is extra ETH the route may use.
    function fill(
        Intent[] calldata intents,
        RouteCall[] calldata route
    ) external payable returns (IntentFill[] memory fills) {
        if (locked) revert Reentrancy();
        locked = true;
        // Never empty, even for an empty route, so the adapter always calls back.
        fills = adapter.fill(intents, abi.encode(route));
        for (uint256 i = 0; i < fills.length; ++i) {
            address buy = fills[i].buyToken;
            if (buy != address(0)) _approve(buy, address(adapter), 0);
            _payCaller(buy);
            _payCaller(fills[i].sellToken);
        }
        _payCaller(address(0));
        locked = false;
    }

    /// @notice Runs the route, then approves the adapter for every ERC-20 the fills owe and sends
    /// it the ETH they owe. Reached only from this contract's own `fill`.
    function intentCallback(IntentFill[] calldata fills, bytes calldata data) external {
        if (msg.sender != address(adapter) || !locked) revert Unauthorized();
        RouteCall[] memory route = abi.decode(data, (RouteCall[]));
        for (uint256 i = 0; i < route.length; ++i) {
            _step(i, route[i]);
        }
        // Several fills may owe the same token, so each adds to the allowance; `fill` resets it.
        uint256 eth;
        for (uint256 i = 0; i < fills.length; ++i) {
            address token = fills[i].buyToken;
            if (token == address(0)) {
                eth += fills[i].buyAmount;
            } else {
                uint256 have = IERC20Allowance(token).allowance(address(this), address(adapter));
                _approve(token, address(adapter), have + fills[i].buyAmount);
            }
        }
        if (eth != 0) _sendEth(address(adapter), eth);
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

    /// One step: check the selector, grant the step's exact allowance,
    /// make the call, reset the allowance to zero.
    function _step(uint256 index, RouteCall memory s) private {
        if (s.data.length >= 4) {
            bytes4 selector = bytes4(s.data);
            if (refuses(selector)) revert RefusedSelector(index, selector);
        }
        bool approves = s.token != address(0);
        if (approves != (s.allowance != 0)) revert InvalidAllowance(index);
        if (approves) _approve(s.token, s.target, s.allowance);
        (bool ok, bytes memory reason) = s.target.call{value: s.value}(s.data);
        if (!ok) revert RouteFailed(index, reason);
        if (approves) _approve(s.token, s.target, 0);
    }

    /// Pays the caller this contract's whole balance of `token` (0: ETH).
    function _payCaller(address token) private {
        if (token == address(0)) {
            uint256 eth = address(this).balance;
            if (eth != 0) _sendEth(msg.sender, eth);
        } else {
            uint256 amount = IERC20Allowance(token).balanceOf(address(this));
            if (amount != 0) _call(token, abi.encodeWithSelector(0xa9059cbb, msg.sender, amount));
        }
    }

    function _sendEth(address to, uint256 amount) private {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert EthTransferFailed();
    }

    /// approve, first resetting to 0 if needed (USDT), as SealPool._approve.
    function _approve(address token, address spender, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(APPROVE, spender, amount));
        if (!_tokenCallOk(token, ok, ret)) {
            _call(token, abi.encodeWithSelector(APPROVE, spender, 0));
            _call(token, abi.encodeWithSelector(APPROVE, spender, amount));
        }
    }

    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!_tokenCallOk(token, ok, ret)) revert TokenCallFailed();
    }

    function _tokenCallOk(address token, bool ok, bytes memory ret) private view returns (bool) {
        if (!ok) return false;
        if (ret.length == 0) return token.code.length != 0;
        return ret.length == 32 && abi.decode(ret, (uint256)) == 1;
    }
}
