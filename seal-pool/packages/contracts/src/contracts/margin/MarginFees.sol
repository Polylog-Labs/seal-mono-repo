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

/// @notice Fee policy for margin closes and reductions. Openings and rescue actions have no margin fee.
/// @dev All rates launch at zero. Decreases apply immediately,
/// increases need fourteen days' notice, and a new schedule replaces (and restarts) any pending
/// proposal. Governance cannot exceed 25 bps, change the pool manager or shorten the notice.
contract MarginFees {
    uint256 private constant FEE_DENOMINATOR = MarginConstants.FEE_DENOMINATOR;
    /// @notice The highest closing rate, in basis points: the protocol-wide 25 bps ceiling.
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

    /// @notice An increase was scheduled.
    /// @param privateBps The scheduled private rate.
    /// @param publicBps The scheduled public rate.
    /// @param readyAt When `activateFees` may apply them.
    event FeesScheduled(uint256 privateBps, uint256 publicBps, uint256 readyAt);
    /// @notice The rates in force changed.
    /// @param privateBps The private rate now in force.
    /// @param publicBps The public rate now in force.
    event FeesActivated(uint256 privateBps, uint256 publicBps);
    /// @notice A scheduled increase was withdrawn.
    /// @param privateBps The withdrawn private rate.
    /// @param publicBps The withdrawn public rate.
    event FeesCancelled(uint256 privateBps, uint256 publicBps);

    /// @param poolManager The pool's manager.
    constructor(address poolManager) {
        if (poolManager == address(0)) revert ZeroPoolManager();
        POOL_MANAGER = poolManager;
    }

    modifier onlyPoolManager() {
        _checkPoolManager();
        _;
    }

    /// @notice Lower rates take effect now. Any increase waits the full notice period and replaces a pending
    /// schedule.
    /// @param privateBps The private rate, in basis points.
    /// @param publicBps The public rate, in basis points.
    function scheduleFees(uint256 privateBps, uint256 publicBps) external onlyPoolManager {
        if (privateBps > MAX_FEE_BPS || publicBps > MAX_FEE_BPS) revert FeesAboveMaximum(privateBps, publicBps);
        if (readyAt != 0) _cancel();
        bool increase = privateBps > privateFeeBps || publicBps > publicFeeBps;
        bool decrease = privateBps < privateFeeBps || publicBps < publicFeeBps;
        if (privateBps <= privateFeeBps) privateFeeBps = privateBps;
        if (publicBps <= publicFeeBps) publicFeeBps = publicBps;
        if (decrease || !increase) emit FeesActivated(privateFeeBps, publicFeeBps);
        if (!increase) return;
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
        if (block.timestamp < readyAt) revert FeesNotReady(readyAt);
        privateFeeBps = pendingPrivateFeeBps;
        publicFeeBps = pendingPublicFeeBps;
        readyAt = 0;
        emit FeesActivated(privateFeeBps, publicFeeBps);
    }

    /// @notice The closing fee on `grossCollateral` at the rate in force.
    /// @param publicMode Whether to use the public rate.
    /// @param grossCollateral Collateral a close withdraws.
    /// @return The fee, rounded down.
    function quote(bool publicMode, uint256 grossCollateral) external view returns (uint256) {
        uint256 bps = publicMode ? publicFeeBps : privateFeeBps;
        // Floor rounding never exceeds the hard percentage cap, even for dust orders.
        return grossCollateral / FEE_DENOMINATOR * bps + grossCollateral % FEE_DENOMINATOR * bps / FEE_DENOMINATOR;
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
