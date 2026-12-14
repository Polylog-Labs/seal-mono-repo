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

import {SealPool} from "../pool/SealPool.sol";
import {TransactPV} from "../verifiers/TransactPV.sol";

interface IERC20Conv {
    function balanceOf(address) external view returns (uint256);
}

/// @title Private idle <-> Aave conversion on SealPool
/// @notice The owner's transact proof pays `publicOut` shares of one position of a token to this
/// adapter (`transactForAction`, recipient = adapter), bound to
/// `actionHash = convertHash(toPosition, ownerPrecommitment)`; the adapter deposits every token
/// it received into the other mode of the same token for `ownerPrecommitment`. Idle -> Aave
/// supplies the tokens; Aave -> idle withdraws them; ETH goes through the pool's WETH handling.
/// No address of the owner appears: only the precommitment. Anyone may submit; an optional
/// relayer is paid `fee` (token units, bound by the proof) by the pool.
/// Immutable, ownerless, feeless; holds funds only inside `convert`. See docs/SPEC.md §4.11.
contract ConvertAdapter {
    /// Domain tag of conversion hashes.
    bytes32 public constant CONVERT_DOMAIN = keccak256("pq3.convert");
    /// `positionId` bit that holds the mode (mode 0 idle, mode 1 Aave).
    uint256 private constant MODE_BIT = 1 << 160;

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

    /// @notice The action hash the owner's proof binds:
    /// `keccak256(abi.encode(CONVERT_DOMAIN, chainId, adapter, toPosition, ownerPrecommitment))`.
    function convertHash(uint256 toPosition, bytes32 ownerPrecommitment) public view returns (bytes32) {
        bytes memory enc = abi.encode(CONVERT_DOMAIN, block.chainid, address(this), toPosition, ownerPrecommitment);
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(enc);
    }

    /// @notice Runs the owner's proof, which pays `publicOut` shares of `(token, mode)` here
    /// (less `fee` to `relayer`), and deposits all of it into `toPosition = (token, 1 - mode)`
    /// for `ownerPrecommitment`. The proof context also binds `relayer`, `fee`, `memoHash`, `hint` and `expiry`.
    /// @return cm The owner's new note.
    /// @return shares Its shares of `toPosition`.
    function convert(
        bytes calldata proof,
        uint256[124] calldata pv,
        address relayer,
        uint256 fee,
        uint256 toPosition,
        bytes32 ownerPrecommitment,
        bytes32 memoHash,
        bytes32 hint,
        uint256 expiry
    ) external nonReentrant returns (bytes32 cm, uint256 shares) {
        uint256 from = TransactPV.positionId(pv);
        uint256 sharesIn = TransactPV.publicOut(pv);
        if (sharesIn == 0) revert NothingWithdrawn();
        // The same token, the other mode: a valid position is mode 0 or 1, so the flip is the other.
        if (toPosition != from ^ MODE_BIT) revert NotTheOtherMode();
        // With relayer 0 the pool pays the fee to its caller, this adapter: it would be deposited.
        if (relayer == address(0) && fee != 0) revert FeeWithoutRelayer();
        // forge-lint: disable-next-line(unsafe-typecast)
        address token = address(uint160(from));
        uint256 held = _balance(token);
        pool.transactForAction(
            proof, pv, relayer, fee, convertHash(toPosition, ownerPrecommitment), memoHash, hint, expiry
        );
        uint256 amount = _balance(token) - held;
        if (amount == 0) revert NothingWithdrawn();
        uint256 mode = toPosition >> 160;
        if (token == address(0)) {
            (cm, shares) = pool.deposit{value: amount}(token, amount, ownerPrecommitment, mode, bytes32(0));
        } else {
            _approve(token, amount);
            (cm, shares) = pool.deposit(token, amount, ownerPrecommitment, mode, bytes32(0));
            // The pool pulls exactly `amount`; leave no allowance whatever the token does.
            _approve(token, 0);
        }
        if (_balance(token) != held) revert InexactDeposit();
        emit Converted(from, toPosition, sharesIn, amount, shares, cm);
    }

    function _balance(address token) private view returns (uint256) {
        return token == address(0) ? address(this).balance : IERC20Conv(token).balanceOf(address(this));
    }

    /// approve(pool, amount), first resetting to 0 if needed (USDT), as SealPool._approve.
    function _approve(address token, uint256 amount) private {
        if (!_try(token, abi.encodeWithSelector(0x095ea7b3, address(pool), amount))) {
            if (
                !_try(token, abi.encodeWithSelector(0x095ea7b3, address(pool), 0))
                    || !_try(token, abi.encodeWithSelector(0x095ea7b3, address(pool), amount))
            ) revert TokenCallFailed();
        }
    }

    /// Success with no return data (from a contract) or exactly one ABI-encoded true.
    function _try(address token, bytes memory data) private returns (bool) {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok) return false;
        if (ret.length == 0) return token.code.length != 0;
        return ret.length == 32 && abi.decode(ret, (uint256)) == 1;
    }
}
