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

import {IMarginWETH} from "./MarginTypes.sol";
import {IERC20} from "@oz/interfaces/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";

/// @notice Stateless WETH to wstETH staking for margin LOOP actions. Each margin account
/// implementation deploys one, so accounts never hold ETH and need no payable entry point.
/// @dev wstETH's receive function submits the ETH to Lido and mints wstETH to the sender. Anyone
/// may stake their own WETH here; nothing is stored and donated balances are never paid out.
contract MarginLidoStaking {
    using SafeERC20 for IERC20;
    using SafeERC20 for IMarginWETH;

    /// @notice Wrapped ether, unwrapped here before staking.
    IMarginWETH public immutable WETH;
    /// @notice Lido's wstETH, which mints to whoever sends it ETH.
    IERC20 public immutable WSTETH;

    /// @notice WETH or wstETH has no code, or they are the same address.
    error InvalidRoute();
    /// @notice ETH arrived from an address other than WETH.
    error UnexpectedEth();
    /// @notice wstETH refused the ETH, for example while Lido staking is paused or at its limit.
    error StakeFailed();
    /// @notice wstETH minted nothing.
    error NothingMinted();

    /// @param weth Wrapped ether.
    /// @param wstETH Lido's wstETH.
    constructor(IMarginWETH weth, IERC20 wstETH) {
        if (address(weth).code.length == 0 || address(wstETH).code.length == 0 || address(weth) == address(wstETH)) {
            revert InvalidRoute();
        }
        WETH = weth;
        WSTETH = wstETH;
    }

    /// @dev WETH unwraps with a 2,300 gas stipend, so this only compares an immutable.
    receive() external payable {
        if (msg.sender != address(WETH)) revert UnexpectedEth();
    }

    /// @notice Pulls `amount` WETH from the caller and returns the wstETH Lido minted for it.
    /// Paused staking or an exhausted Lido stake limit reverts.
    /// @param amount WETH to stake.
    /// @return minted wstETH paid to the caller.
    function stake(uint256 amount) external returns (uint256 minted) {
        WETH.safeTransferFrom(msg.sender, address(this), amount);
        WETH.withdraw(amount);
        uint256 before = WSTETH.balanceOf(address(this));
        (bool ok,) = address(WSTETH).call{value: amount}("");
        if (!ok) revert StakeFailed();
        minted = WSTETH.balanceOf(address(this)) - before;
        if (minted == 0) revert NothingMinted();
        WSTETH.safeTransfer(msg.sender, minted);
    }
}
