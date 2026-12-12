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

import {SealDepositAddress, DepositTerms, Rescue, depositFeeCap} from "./SealDepositAddress.sol";
import {SealPool} from "../pool/SealPool.sol";

interface IERC20Fac {
    function balanceOf(address) external view returns (uint256);
}

/// @title Deposit addresses: one fresh, ordinary-looking address per deposit
/// @notice An exchange can pay a deposit address like any address; anyone can then sweep it into a
/// private note for its owner, for a capped fee. Each address is a `SealDepositAddress` minimal
/// proxy with immutable arguments `abi.encode(terms)` at the CREATE2 address `addressOf(terms)`,
/// deployed by the first `sweep` or `rescue` that needs it. An owner computes it off chain from
/// the terms and this factory before anything is on chain. The factory checks the terms for both
/// the address and the deployment, so an address whose sweep the pool would always refuse is
/// never handed out. No owner, storage or upgrade. See docs/SPEC.md §4.12.
contract SealDepositAddressFactory {
    /// The highest fee rate an address may allow: 10% of the amount swept.
    uint256 public constant MAX_FEE_BPS = 1000;
    /// The CREATE2 salt of every address; the arguments already make each address unique.
    bytes32 public constant SALT = bytes32(0);
    /// KoalaBear modulus: every 32-bit limb of a precommitment is below it (SPEC §1.4).
    uint256 private constant P = 2_130_706_433;

    SealPool public immutable pool;
    /// The implementation every address delegates to, deployed by this factory's constructor.
    address public immutable implementation;
    bool private transient locked;

    /// A deposit address was swept into a new note.
    event Swept(address indexed account, address indexed sweeper, uint256 amount, uint256 fee, bytes32 cm);
    /// A token the address's position does not take was moved out under the rescuer's signature.
    event Rescued(
        address indexed account,
        address indexed token,
        address indexed to,
        uint256 amount,
        uint256 fee,
        address submitter
    );

    error Reentrancy();
    error NoCode();
    error InvalidPrecommitment();
    error FeeRateTooHigh(uint256 maxFeeBps);
    error MissingRescuer();
    error BadPosition();
    error IdlePositionRequired(uint256 position);
    error PositionNotRegistered(uint256 position);
    error DeployFailed();

    modifier nonReentrant() {
        if (locked) revert Reentrancy();
        locked = true;
        _;
        locked = false;
    }

    constructor(SealPool pool_) {
        if (address(pool_).code.length == 0) revert NoCode();
        pool = pool_;
        implementation = address(new SealDepositAddress(pool_));
    }

    /// @notice The clone arguments of the address with `terms`: `abi.encode(terms)`. Reverts for
    /// terms no address may have.
    function argsOf(DepositTerms calldata terms) public view returns (bytes memory) {
        if (terms.precommitment == bytes32(0) || !_isCanonical(terms.precommitment)) {
            revert InvalidPrecommitment();
        }
        if (terms.maxFeeBps > MAX_FEE_BPS) revert FeeRateTooHigh(terms.maxFeeBps);
        if (terms.rescuer == address(0)) revert MissingRescuer();
        // forge-lint: disable-next-line(unsafe-typecast)
        address token = address(uint160(terms.position));
        uint256 mode = terms.position >> 160;
        // Reverts for an unknown or disabled mode; a mismatch catches bits above the mode.
        if (mode > 1 || pool.positionId(token, mode) != terms.position) revert BadPosition();
        // Deposits accept listed positions only (SPEC §4.9): never hand out an address whose
        // sweep would always revert. Listing is add-only, so a listed position stays listed.
        if (!pool.registered(terms.position)) revert PositionNotRegistered(terms.position);
        // As seal-pool-mono: on Ethereum mainnet an address deposits into idle positions only, so
        // a frozen or capped Aave reserve can never hold a deposit in the address.
        if (block.chainid == 1 && mode != 0) revert IdlePositionRequired(terms.position);
        return abi.encode(terms);
    }

    /// @notice The deposit address with `terms`, deployed or not.
    function addressOf(DepositTerms calldata terms) public view returns (address) {
        return _predict(argsOf(terms));
    }

    /// @notice What a sweep of the address would take now, and the largest fee it may pay.
    function quote(DepositTerms calldata terms) external view returns (address account, uint256 amount, uint256 cap) {
        account = addressOf(terms);
        // forge-lint: disable-next-line(unsafe-typecast)
        address token = address(uint160(terms.position));
        amount = token == address(0) ? account.balance : IERC20Fac(token).balanceOf(account);
        cap = depositFeeCap(amount, terms);
    }

    /// @notice Deploys the address if it has no code, then deposits its whole balance of the
    /// position's token, less `fee`, into a new note for its precommitment and pays `fee` to the
    /// caller. Anyone may sweep any address: a sweep can pay nobody but the pool and the caller's
    /// capped fee.
    function sweep(
        DepositTerms calldata terms,
        uint256 fee
    ) external nonReentrant returns (address account, uint256 amount, bytes32 cm, uint256 shares) {
        account = _deploy(terms);
        (amount, cm, shares) = SealDepositAddress(payable(account)).sweep(fee, msg.sender);
        emit Swept(account, msg.sender, amount, fee, cm);
    }

    /// @notice Deploys the address if it has no code, then moves its whole balance of a token its
    /// position does not take, under the rescuer's EIP-712 signature. Anyone may submit a signed
    /// rescue, for its fee.
    function rescue(
        DepositTerms calldata terms,
        Rescue calldata request,
        bytes calldata signature
    ) external nonReentrant returns (address account, uint256 amount) {
        account = _deploy(terms);
        amount = SealDepositAddress(payable(account)).rescue(request, signature, msg.sender);
        emit Rescued(account, request.token, request.to, amount, request.fee, msg.sender);
    }

    /// The address with `terms`, deployed first when it has no code. CREATE2 keeps whatever the
    /// address received before it had code.
    function _deploy(DepositTerms calldata terms) private returns (address account) {
        bytes memory args = argsOf(terms);
        account = _predict(args);
        if (account.code.length != 0) return account;
        bytes memory code = _initCode(args);
        address made;
        assembly ("memory-safe") {
            made := create2(0, add(code, 32), mload(code), 0)
        }
        if (made != account) revert DeployFailed();
    }

    function _predict(bytes memory args) private view returns (address) {
        // forge-lint: disable-next-line(asm-keccak256)
        bytes32 code = keccak256(_initCode(args));
        // forge-lint: disable-next-line(asm-keccak256)
        bytes32 h = keccak256(abi.encodePacked(hex"ff", address(this), SALT, code));
        return address(uint160(uint256(h)));
    }

    /// OpenZeppelin Clones 5.2 `_cloneCodeWithImmutableArgs`: the 45-byte ERC-1167 proxy for
    /// `implementation` with `args` appended (`args` is 192 bytes here, far below the limit).
    function _initCode(bytes memory args) private view returns (bytes memory) {
        return abi.encodePacked(
            hex"61",
            // forge-lint: disable-next-line(unsafe-typecast)
            uint16(args.length + 45),
            hex"3d81600a3d39f3363d3d373d3d3d363d73",
            implementation,
            hex"5af43d82803e903d91602b57fd5bf3",
            args
        );
    }

    /// Every 32-bit limb below the KoalaBear modulus (as SealPool._isCanonical).
    function _isCanonical(bytes32 d) private pure returns (bool) {
        uint256 x = uint256(d);
        for (uint256 i = 0; i < 8; ++i) {
            if ((x >> (32 * i)) & 0xffffffff >= P) return false;
        }
        return true;
    }
}
