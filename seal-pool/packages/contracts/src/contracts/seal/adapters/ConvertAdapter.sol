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

import {Position} from "../libraries/Position.sol";
import {TokenCalls} from "../libraries/TokenCalls.sol";
import {SealPool} from "../pool/SealPool.sol";
import {TransactPV} from "../verifiers/TransactPV.sol";

interface IERC20Conv {
    function balanceOf(address) external view returns (uint256);
}

/// @notice Convert a private position between idle and Aave modes for the same token.
/// @dev The proof binds the destination position and owner precommitment. The pool pays
/// any relayer fee and handles ETH wrapping. The adapter redeposits the entire net payout.
contract ConvertAdapter {
    /// Domain tag of conversion hashes.
    bytes32 public constant CONVERT_DOMAIN = keccak256("pq3.convert");

    SealPool public immutable pool;
    bool private transient locked;

    event Converted(
        uint256 indexed fromPosition,
        uint256 indexed toPosition,
        uint256 sharesIn,
        uint256 amount,
        uint256 sharesOut,
        bytes32 commitment
    );

    error Reentrancy();
    error NoCode();
    error NothingWithdrawn();
    error NotTheOtherMode();
    error FeeWithoutRelayer();
    error InexactDeposit();
    error OnlyPool();
    error TokenCallFailed();

    modifier nonReentrant() {
        if (locked) revert Reentrancy();
        locked = true;
        _;
        locked = false;
    }

    constructor(SealPool pool_) {
        if (address(pool_).code.length == 0) revert NoCode();
        pool = pool_;
    }

    /// ETH payouts of the pool (the converted ETH) only.
    receive() external payable {
        if (msg.sender != address(pool)) revert OnlyPool();
    }

    /// @notice Commit the destination and precommitment to this chain and adapter.
    function convertHash(uint256 toPosition, bytes32 ownerPrecommitment) public view returns (bytes32) {
        bytes memory encoded = abi.encode(CONVERT_DOMAIN, block.chainid, address(this), toPosition, ownerPrecommitment);
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(encoded);
    }

    /// @notice Withdraw the source shares and deposit the proceeds in the other mode.
    /// @return cm Commitment of the destination note.
    /// @return shares Shares minted in the destination position.
    function convert(
        bytes calldata proof,
        uint256[76] calldata pv,
        address relayer,
        uint256 fee,
        uint256 toPosition,
        bytes32 ownerPrecommitment,
        bytes32 memoHash,
        bytes32 hint,
        uint256 expiry
    ) external nonReentrant returns (bytes32 cm, uint256 shares) {
        uint256 fromPosition = TransactPV.positionId(pv);
        uint256 sharesIn = TransactPV.publicOut(pv);
        if (sharesIn == 0) revert NothingWithdrawn();
        if (toPosition != Position.otherMode(fromPosition)) revert NotTheOtherMode();
        // The pool defaults an unspecified relayer to its caller, which would redeposit the fee.
        if (relayer == address(0) && fee != 0) revert FeeWithoutRelayer();

        address token = Position.token(fromPosition);
        uint256 balanceBefore = _balance(token);
        // The conversion lock spans both legs. Only the withdrawal delta can fund the new note.
        // forge-lint: disable-next-item
        pool.transactForAction(
            proof, pv, relayer, fee, convertHash(toPosition, ownerPrecommitment), memoHash, hint, expiry
        );
        uint256 amount = _balance(token) - balanceBefore;
        if (amount == 0) revert NothingWithdrawn();

        (cm, shares) = _redeposit(token, amount, ownerPrecommitment, Position.mode(toPosition));
        if (_balance(token) != balanceBefore) revert InexactDeposit();
        // The deposit supplies the new commitment and shares while the conversion lock is held.
        // forge-lint: disable-next-line
        emit Converted(fromPosition, toPosition, sharesIn, amount, shares, cm);
    }

    function _redeposit(
        address token,
        uint256 amount,
        bytes32 precommitment,
        uint256 mode
    ) private returns (bytes32 commitment, uint256 shares) {
        bool isNative = token == address(0);
        if (!isNative && !TokenCalls.approve(token, address(pool), amount)) revert TokenCallFailed();
        // The locked conversion checks that redepositing restores the original balance.
        // forge-lint: disable-next-item
        (commitment, shares) =
            pool.deposit{value: isNative ? amount : 0}(token, amount, precommitment, mode, bytes32(0));
        if (!isNative && !TokenCalls.approve(token, address(pool), 0)) revert TokenCallFailed();
    }

    function _balance(address token) private view returns (uint256) {
        return token == address(0) ? address(this).balance : IERC20Conv(token).balanceOf(address(this));
    }
}
