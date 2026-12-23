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

import {SealFeeCaps} from "./SealFeeCaps.sol";
import {MarginConstants} from "./MarginConstants.sol";
import {MarginTypes} from "./MarginTypes.sol";

/// @notice Closing rates for private and public margin, in basis points of gross withdrawals.
/// @dev Both rates start at the same capped deployment rate. Later increases require notice.
contract MarginFees {
    /// @notice The protocol-wide closing fee ceiling in basis points.
    uint256 public constant MAX_FEE_BPS = MarginConstants.MAX_PROTOCOL_FEE_BPS;
    /// @notice Seconds between scheduling an increase and the earliest moment it can apply.
    uint256 public constant DELAY = SealFeeCaps.FEE_INCREASE_DELAY;
    /// @notice The only address that may schedule or cancel rates, and the receiver of claimed fees.
    address public immutable POOL_MANAGER;
    /// @notice Closing rate of private margin, in basis points of the collateral a close withdraws.
    uint256 public privateFeeBps;
    /// @notice Closing rate of public margin, in basis points of the collateral a close withdraws.
    uint256 public publicFeeBps;
    /// @notice The scheduled private rate. Meaningful only while `readyAt` is nonzero.
    uint256 public pendingPrivateFeeBps;
    /// @notice The scheduled public rate. Meaningful only while `readyAt` is nonzero.
    uint256 public pendingPublicFeeBps;
    /// @notice When the scheduled rates may be activated. Zero when none are scheduled.
    uint256 public readyAt;

    /// @notice The pool manager is the zero address.
    error ZeroPoolManager();
    /// @notice The caller is not `POOL_MANAGER`.
    error Unauthorized();
    /// @notice A rate exceeds `MAX_FEE_BPS`.
    error FeesAboveMaximum(uint256 privateBps, uint256 publicBps);
    /// @notice No rates are scheduled.
    error NoPendingFees();
    /// @notice The scheduled rates cannot apply before `readyAt`.
    error FeesNotReady(uint256 readyAt);

    event FeesScheduled(uint256 privateBps, uint256 publicBps, uint256 readyAt);
    event FeesActivated(uint256 privateBps, uint256 publicBps);
    event FeesCancelled(uint256 privateBps, uint256 publicBps);

    constructor(address poolManager, uint256 initialFeeBps) {
        if (poolManager == address(0)) revert ZeroPoolManager();
        if (initialFeeBps > MAX_FEE_BPS) revert FeesAboveMaximum(initialFeeBps, initialFeeBps);
        POOL_MANAGER = poolManager;
        privateFeeBps = initialFeeBps;
        publicFeeBps = initialFeeBps;
        emit FeesActivated(initialFeeBps, initialFeeBps);
    }

    modifier onlyPoolManager() {
        _checkPoolManager();
        _;
    }

    /// @notice Apply decreases immediately and restart the notice period for increases.
    /// @dev A mixed change activates the lower rate before scheduling the final pair.
    function scheduleFees(uint256 privateBps, uint256 publicBps) external onlyPoolManager {
        if (privateBps > MAX_FEE_BPS || publicBps > MAX_FEE_BPS) revert FeesAboveMaximum(privateBps, publicBps);
        if (readyAt != 0) _cancel();

        bool hasIncrease = privateBps > privateFeeBps || publicBps > publicFeeBps;
        bool hasDecrease = privateBps < privateFeeBps || publicBps < publicFeeBps;
        // An unchanged pair also emits FeesActivated, without rewriting either rate.
        if (hasDecrease || !hasIncrease) {
            if (privateBps < privateFeeBps) privateFeeBps = privateBps;
            if (publicBps < publicFeeBps) publicFeeBps = publicBps;
            emit FeesActivated(privateFeeBps, publicFeeBps);
        }
        if (!hasIncrease) return;

        pendingPrivateFeeBps = privateBps;
        pendingPublicFeeBps = publicBps;
        readyAt = block.timestamp + DELAY;
        emit FeesScheduled(privateBps, publicBps, readyAt);
    }

    /// @notice Withdraw the scheduled increase.
    function cancelFees() external onlyPoolManager {
        if (readyAt == 0) revert NoPendingFees();
        _cancel();
    }

    /// @notice Anyone may activate the exact scheduled rates after notice.
    function activateFees() external {
        if (readyAt == 0) revert NoPendingFees();
        // Compare with the notice period scheduled on this same chain.
        // forge-lint: disable-next-line
        if (block.timestamp < readyAt) revert FeesNotReady(readyAt);
        privateFeeBps = pendingPrivateFeeBps;
        publicFeeBps = pendingPublicFeeBps;
        readyAt = 0;
        emit FeesActivated(privateFeeBps, publicFeeBps);
    }

    /// @notice Quote the active closing fee on gross collateral, rounded down.
    function quote(bool publicMode, uint256 grossCollateral) external view returns (uint256) {
        return MarginTypes.closingFee(grossCollateral, publicMode ? publicFeeBps : privateFeeBps);
    }

    function _checkPoolManager() private view {
        if (msg.sender != POOL_MANAGER) revert Unauthorized();
    }

    function _cancel() private {
        emit FeesCancelled(pendingPrivateFeeBps, pendingPublicFeeBps);
        delete pendingPrivateFeeBps;
        delete pendingPublicFeeBps;
        delete readyAt;
    }
}
