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

import {Create2} from "@oz/utils/Create2.sol";
import {MinimalProxy} from "../libraries/MinimalProxy.sol";
import {Position} from "../libraries/Position.sol";
import {TransactPV} from "../verifiers/TransactPV.sol";
import {SealDepositAddress, DepositTerms, Rescue, depositFeeCap} from "./SealDepositAddress.sol";
import {SealPool} from "../pool/SealPool.sol";

interface IERC20Fac {
    function balanceOf(address) external view returns (uint256);
}

/// @notice Predict and deploy deposit addresses bound to immutable sweep and rescue terms.
/// @dev An address may receive funds before deployment. The same checks govern prediction
/// and sweeping, and positions remain registered permanently (SPEC §4.12). Rescue checks only
/// the rescuer's signature, so it also works where the position is not registered.
contract SealDepositAddressFactory {
    /// The maximum rate is 10% of the amount swept.
    uint256 public constant MAX_FEE_BPS = 1000;
    /// The immutable arguments already distinguish CREATE2 addresses, so a fixed salt suffices.
    bytes32 public constant SALT = bytes32(0);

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

    /// @notice Validate the terms and encode the immutable arguments appended to the proxy.
    function argsOf(DepositTerms calldata terms) public view returns (bytes memory) {
        if (terms.precommitment == bytes32(0)) revert InvalidPrecommitment();
        if (!TransactPV.isCanonicalDigest(terms.precommitment)) revert InvalidPrecommitment();
        if (terms.maxFeeBps > MAX_FEE_BPS) revert FeeRateTooHigh(terms.maxFeeBps);
        if (terms.rescuer == address(0)) revert MissingRescuer();
        address token = Position.token(terms.position);
        uint256 mode = Position.mode(terms.position);
        if (mode > Position.AAVE || pool.positionId(token, mode) != terms.position) revert BadPosition();
        if (!pool.registered(terms.position)) revert PositionNotRegistered(terms.position);
        // A reserve can freeze or reach its supply cap after the address receives funds.
        if (mode != Position.IDLE) revert IdlePositionRequired(terms.position);
        return abi.encode(terms);
    }

    /// @notice Predict the deposit address for these terms before or after deployment.
    function addressOf(DepositTerms calldata terms) public view returns (address) {
        return _predict(MinimalProxy.initCodeWithArgs(implementation, argsOf(terms)));
    }

    /// @notice Return the current balance and maximum sweep fee for the bound token.
    function quote(DepositTerms calldata terms) external view returns (address account, uint256 amount, uint256 cap) {
        account = addressOf(terms);
        address token = Position.token(terms.position);
        amount = token == address(0) ? account.balance : IERC20Fac(token).balanceOf(account);
        cap = depositFeeCap(amount, terms);
    }

    /// @notice Deploy if needed, deposit the bound balance and pay the caller a capped fee.
    // The factory lock covers the proxy call and the event reporting its returned commitment.
    function sweep(
        DepositTerms calldata terms,
        uint256 fee
    ) external nonReentrant returns (address account, uint256 amount, bytes32 cm, uint256 shares) {
        account = _deploy(argsOf(terms));
        // forge-lint: disable-next-line
        (amount, cm, shares) = SealDepositAddress(payable(account)).sweep(fee, msg.sender);
        // forge-lint: disable-next-line
        emit Swept(account, msg.sender, amount, fee, cm);
    }

    /// @notice Deploy if needed and execute a signed rescue of an unbound asset.
    /// @dev The address follows from the terms alone: CREATE2 binds every term, so the rescuer is the
    /// only check. A transfer to the address on a chain where its position is not registered stays
    /// recoverable, and the proxy still refuses the bound token.
    // The factory lock covers the proxy call and the event reporting the recovered amount.
    function rescue(
        DepositTerms calldata terms,
        Rescue calldata request,
        bytes calldata signature
    ) external nonReentrant returns (address account, uint256 amount) {
        if (terms.rescuer == address(0)) revert MissingRescuer();
        account = _deploy(abi.encode(terms));
        // forge-lint: disable-next-line
        amount = SealDepositAddress(payable(account)).rescue(request, signature, msg.sender);
        // forge-lint: disable-next-line
        emit Rescued(account, request.token, request.to, amount, request.fee, msg.sender);
    }

    function _deploy(bytes memory args) private returns (address account) {
        bytes memory code = MinimalProxy.initCodeWithArgs(implementation, args);
        account = _predict(code);
        if (account.code.length != 0) return account;
        if (MinimalProxy.deploy(code, SALT) != account) revert DeployFailed();
    }

    function _predict(bytes memory code) private view returns (address) {
        // forge-lint: disable-next-line(asm-keccak256)
        return Create2.computeAddress(SALT, keccak256(code));
    }
}
