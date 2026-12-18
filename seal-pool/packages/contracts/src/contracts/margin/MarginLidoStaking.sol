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

/// @notice Stake WETH through Lido without requiring a payable margin account.
/// @dev Only the wstETH minted by the current stake belongs to the caller.
contract MarginLidoStaking {
    using SafeERC20 for IERC20;
    using SafeERC20 for IMarginWETH;

    /// @notice Wrapped ether, unwrapped here before staking.
    IMarginWETH public immutable WETH;
    /// @notice The wstETH contract stakes incoming ETH and mints to the sender.
    IERC20 public immutable WSTETH;

    /// @notice WETH or wstETH has no code, or they are the same address.
    error InvalidRoute();
    /// @notice ETH arrived from an address other than WETH.
    error UnexpectedEth();
    /// @notice The staking contract rejected the ETH transfer.
    error StakeFailed();
    /// @notice wstETH minted nothing.
    error NothingMinted();

    /// @param weth Wrapped ether.
    /// @param wstETH Lido's wstETH.
    // forge-lint: disable-next-line(mixed-case-variable)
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

    /// @notice Unwrap the caller's WETH and return the wstETH minted for this deposit.
    /// @dev A staking pause or exhausted Lido stake limit reverts the entire action.
    function stake(uint256 amount) external returns (uint256 minted) {
        WETH.safeTransferFrom(msg.sender, address(this), amount);
        WETH.withdraw(amount);
        uint256 balanceBefore = WSTETH.balanceOf(address(this));
        (bool success,) = address(WSTETH).call{value: amount}("");
        if (!success) revert StakeFailed();
        minted = WSTETH.balanceOf(address(this)) - balanceBefore;
        if (minted == 0) revert NothingMinted();
        WSTETH.safeTransfer(msg.sender, minted);
    }
}
