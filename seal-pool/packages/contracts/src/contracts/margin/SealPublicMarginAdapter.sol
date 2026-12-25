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

import {IERC1271} from "@oz/interfaces/IERC1271.sol";
import {Clones} from "@oz/proxy/Clones.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@oz/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@oz/utils/cryptography/ECDSA.sol";
import {EIP712} from "@oz/utils/cryptography/EIP712.sol";
import {ReentrancyGuard} from "@oz/utils/ReentrancyGuard.sol";
import {MarginConstants} from "./MarginConstants.sol";
import {MarginFees} from "./MarginFees.sol";
import {IMarginAave, IMarginWETH, MarginTypes} from "./MarginTypes.sol";
import {SealMarginAccount} from "./SealMarginAccount.sol";
import {IUniswapV3Factory} from "./IMarginSwap.sol";

/// @notice Execute wallet-funded Aave margin actions for EOA and ERC-1271 controllers.
/// @dev A controller submits directly or signs an EIP-712 authorization. An action naming
/// a relayer must come from that relayer, including a USDC sponsor. Each adapter deploys its own account implementation.
/// The public adapter grants no token allowances and never calls the privacy pool.
contract SealPublicMarginAdapter is ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    uint256 private constant SIGNATURE_BYTES = 65;

    /// @notice Deployment identity only. No calls or approvals go to this address.
    address public immutable POOL;
    /// @notice The Aave V3 pool accounts lend and borrow on.
    IMarginAave public immutable AAVE;
    /// @notice The Uniswap V3 factory whose pools accounts swap through.
    IUniswapV3Factory public immutable FACTORY;
    /// @notice The closing-fee policy.
    MarginFees public immutable FEES;
    /// @notice The margin account implementation this adapter clones.
    address public immutable IMPLEMENTATION;
    /// @notice Incremented after every state change a controller authorizes, so wallets can detect them.
    mapping(address controller => uint256 revision) public controllerRevision;
    /// @notice Whether an address is a margin account this adapter created.
    mapping(address => bool) public isAccount;
    /// @notice Closing fees accrued per collateral token and not yet claimed.
    mapping(IERC20 => uint256) public protocolFees;
    /// @notice Markets (collateral, debt, fee tier) an account has opened.
    mapping(address => mapping(bytes32 => bool)) public markets;
    /// @notice An exit may use any fee tier of an opened pair if the original pool loses liquidity.
    mapping(address => mapping(bytes32 => bool)) public pairs;

    /// @notice `target`, a constructor dependency, has no code.
    error MissingCode(address target);
    /// @notice The action's deadline has passed.
    error ActionExpired();
    /// @notice The action's controller is the zero address.
    error ZeroController();
    /// @notice The collateral and debt asset are the same token.
    error SameAsset();
    /// @notice SHIELD and WITHDRAW_PENDING exist only for private settlement.
    error UnsupportedOperation(MarginTypes.Operation operation);
    /// @notice The action specifies private settlement terms.
    error PrivateFieldSet();
    /// @notice A named relayer must submit the action. A fee requires a named relayer.
    error UnauthorizedRelayer();
    /// @notice `asset` is not an Aave reserve with the token the market needs.
    error UnlistedReserve(address asset);
    /// @notice The controller neither sent the action nor signed it.
    error Unauthorized();
    /// @notice The signature is not the controller's.
    error InvalidSignature();
    /// @notice `account` is not a margin account of this adapter.
    error UnknownAccount(address account);
    /// @notice The account belongs to another controller.
    error WrongController();
    /// @notice A new account's first action does not carry nonce zero.
    error NewAccountNonce();
    /// @notice A new account's salt is zero.
    error ZeroSalt();
    /// @notice The action's account is not the address its controller and salt derive.
    error AccountAddressMismatch();
    /// @notice The action's market has not been opened on the account.
    error UnknownMarket();
    /// @notice An action that does not close charges a protocol fee.
    error UnexpectedProtocolFee();
    /// @notice A funded action carries no margin.
    error ZeroMargin();
    /// @notice An unfunded action carries margin.
    error UnexpectedMargin();
    /// @notice An unfunded action carries a permit.
    error UnexpectedPermit();
    /// @notice The relayer fee `fee` exceeds a tenth of the funding or proceeds, `maximum`.
    error RelayerFeeTooHigh(uint256 fee, uint256 maximum);
    /// @notice The permit signature is not 65 bytes.
    error InvalidPermitLength(uint256 length);
    /// @notice The controller has not approved this adapter for the funding.
    error InsufficientAllowance();
    /// @notice Pulling the funding raised this adapter's balance by `received`.
    error InexactPull(uint256 received);
    /// @notice The account did not receive exactly the margin.
    error InexactMarginTransfer();
    /// @notice The proceeds cannot cover the fees and signed minimum. `required` is their sum, capped at uint256 max.
    error InsufficientProceeds(uint256 proceeds, uint256 required);
    /// @notice A batch holds `count` actions, none or more than `MarginTypes.MAX_BATCH_ACTIONS`.
    error InvalidBatchSize(uint256 count);
    /// @notice A batch step names another account or controller than the first step.
    error BatchAccountMismatch();
    /// @notice A batch step is not a REDUCE or CLOSE.
    error BatchOperationNotAllowed(MarginTypes.Operation operation);
    /// @notice The adapter's balances did not end at their start plus the fees it accrued.
    error BalanceMismatch();

    event ControllerRevisionAdvanced(address indexed controller, uint256 revision);
    event ProtocolFeeAccrued(address indexed asset, uint256 amount);
    event ProtocolFeesClaimed(address indexed asset, address indexed poolManager, uint256 amount);
    event PositionOpened(address indexed account, address indexed controller, bytes32 salt);
    event MarketAdded(address indexed account, address collateral, address debt, uint24 poolFee);
    /// @dev Proceeds are gross collateral released before fees.
    event MarginExecuted(address indexed account, uint8 operation, uint256 nonce, uint256 proceeds);
    event CollateralDisabled(address indexed account, address indexed asset);

    /// @param pool The SEAL pool identifying this deployment.
    /// @param aave The Aave V3 pool.
    /// @param factory The Uniswap V3 factory.
    /// @param fees The closing-fee policy.
    /// @param weth WETH for LOOP, or zero together with wstETH to disable staking.
    /// @param wstETH Lido's wstETH, or zero together with `weth`.
    constructor(
        // POOL identifies the deployment only. It receives no calls, assets or allowances.
        // forge-lint: disable-next-line
        address pool,
        IMarginAave aave,
        IUniswapV3Factory factory,
        MarginFees fees,
        IMarginWETH weth,
        // forge-lint: disable-next-line(mixed-case-variable)
        IERC20 wstETH
    ) EIP712("SEAL Public Margin", "1") {
        _requireCode(address(aave));
        _requireCode(address(factory));
        _requireCode(address(fees));
        POOL = pool;
        AAVE = aave;
        FACTORY = factory;
        FEES = fees;
        IMPLEMENTATION = address(new SealMarginAccount(aave, factory, weth, wstETH));
    }

    /// @notice Pay accrued closing fees to the immutable pool manager.
    /// @dev Anyone may trigger payment. A failed transfer restores the fee balance.
    function claimFees(IERC20 asset) external nonReentrant returns (uint256 amount) {
        amount = protocolFees[asset];
        delete protocolFees[asset];
        address poolManager = FEES.POOL_MANAGER();
        if (amount != 0) asset.safeTransfer(poolManager, amount);
        emit ProtocolFeesClaimed(address(asset), poolManager, amount);
    }

    /// @notice Predict the clone address for the given controller and salt.
    function accountFor(address controller, bytes32 salt) public view returns (address) {
        return
            Clones.predictDeterministicAddress(IMPLEMENTATION, MarginTypes.accountSalt(controller, salt), address(this));
    }

    /// @notice EIP-712 digest for one relayed action.
    function actionHash(MarginTypes.Action calldata a) public view returns (bytes32) {
        return _hashTypedDataV4(MarginTypes.hash(a));
    }

    /// @notice Create an account and register its first market before funding.
    /// @dev An opening action may also create the account atomically.
    function createAccount(
        bytes32 salt,
        address collateral,
        address debt,
        uint24 poolFee
    ) external nonReentrant returns (address account) {
        if (salt == bytes32(0)) revert ZeroSalt();
        if (collateral == debt) revert SameAsset();
        _checkReserves(collateral, debt);
        account = _createAccount(msg.sender, salt, collateral, debt, poolFee);
        (bytes32 market, bytes32 pair) = _marketKeys(collateral, debt, poolFee);
        markets[account][market] = true;
        pairs[account][pair] = true;
        // The creation lock spans initialization and recording the new account and market.
        // forge-lint: disable-next-line
        emit PositionOpened(account, msg.sender, salt);
        // forge-lint: disable-next-line
        emit MarketAdded(account, collateral, debt, poolFee);
        _advanceController(msg.sender);
    }

    /// @notice Execute one authorized action.
    /// @param signature Controller signature, or empty for a direct submission.
    /// @param permitSignature Optional EIP-2612 permit for margin plus the relayer fee.
    /// @return proceeds Gross collateral released before fees.
    function execute(
        MarginTypes.Action calldata a,
        bytes calldata signature,
        bytes calldata permitSignature
    ) external nonReentrant returns (uint256 proceeds) {
        MarginTypes.Action calldata action = a;
        _validateAction(action);
        _authorize(action, signature);
        _prepareMarket(action);
        if (MarginTypes.funded(action.operation)) {
            proceeds = _executeFunded(action, permitSignature);
        } else {
            if (action.margin != 0) revert UnexpectedMargin();
            if (permitSignature.length != 0) revert UnexpectedPermit();
            proceeds = _executeExit(action);
        }
        // Report realized proceeds before releasing the execution lock.
        // forge-lint: disable-next-line
        emit MarginExecuted(action.account, uint8(action.operation), action.nonce, proceeds);
        _advanceController(action.controller);
    }

    /// @notice EIP-712 digest of the ordered actions in a margin batch.
    function batchHash(MarginTypes.Action[] calldata actions) public view returns (bytes32) {
        return _hashTypedDataV4(MarginTypes.hashBatch(actions));
    }

    /// @notice Atomically REDUCE or CLOSE several markets on a single account.
    /// @param signature Controller signature over the batch, or empty for a direct submission.
    /// @return proceeds Gross collateral released by each action, in order.
    function executeBatch(
        MarginTypes.Action[] calldata actions,
        bytes calldata signature
    ) external nonReentrant returns (uint256[] memory proceeds) {
        uint256 count = actions.length;
        if (count == 0 || count > MarginTypes.MAX_BATCH_ACTIONS) revert InvalidBatchSize(count);
        address account = actions[0].account;
        address controller = actions[0].controller;
        _authorizeBatch(actions, controller, signature);
        if (!isAccount[account]) revert UnknownAccount(account);
        // Initialization fixes the controller for the life of the account.
        address owner = SealMarginAccount(account).controller();
        proceeds = new uint256[](count);
        for (uint256 i; i < count; ++i) {
            MarginTypes.Action calldata action = actions[i];
            _validateBatchAction(action, account, controller);
            // Check ownership after the action terms, in the same order as a single exit.
            // forge-lint: disable-next-line
            if (action.controller != owner) revert WrongController();
            _requirePair(account, _pairKey(action.collateral, action.debt));
            proceeds[i] = _executeExit(action);
            // Report each completed exit in signed order under the batch lock.
            // forge-lint: disable-next-line
            emit MarginExecuted(account, uint8(action.operation), action.nonce, proceeds[i]);
        }
        _advanceController(controller);
    }

    /// @notice Stop counting `asset`, which somebody else supplied for the account, as its Aave collateral.
    /// @dev Only the controller, sending the call itself. The account keeps its selected collateral counted.
    function disableCollateral(address account, address asset) external nonReentrant {
        if (!isAccount[account]) revert UnknownAccount(account);
        if (msg.sender != SealMarginAccount(account).controller()) revert Unauthorized();
        // The adapter lock spans the account call, the event and the revision.
        // forge-lint: disable-next-line
        SealMarginAccount(account).disableCollateral(asset);
        // forge-lint: disable-next-line
        emit CollateralDisabled(account, asset);
        _advanceController(msg.sender);
    }

    function _advanceController(address controller) private {
        // All callers advance the revision under the same adapter lock after success.
        // forge-lint: disable-next-line
        emit ControllerRevisionAdvanced(controller, ++controllerRevision[controller]);
    }

    // --- Funding and exits ---

    /// @dev Funded actions pay no protocol fee. Refund only input received during this action.
    /// REPAY and LOOP use debt as input, so the adapter must also protect its collateral balance.
    function _executeFunded(
        MarginTypes.Action calldata action,
        bytes calldata permitSignature
    ) private returns (uint256 proceeds) {
        if (action.maxProtocolFee != 0) revert UnexpectedProtocolFee();
        IERC20 input = IERC20(MarginTypes.input(action));
        IERC20 collateral = IERC20(action.collateral);
        uint256 inputBefore = input.balanceOf(address(this));
        bool separateCollateral = address(input) != action.collateral;
        uint256 collateralBefore = 0;
        if (separateCollateral) collateralBefore = collateral.balanceOf(address(this));

        _fund(action, input, permitSignature);
        uint256 fee;
        // The execution lock stays set until refunds and balance checks finish.
        // forge-lint: disable-next-line
        (proceeds, fee) = SealMarginAccount(action.account).execute(action, 0);
        if (fee != 0) revert UnexpectedProtocolFee();
        _pay(input, action.relayer, action.relayerFee);
        _pay(input, action.controller, input.balanceOf(address(this)) - inputBefore);

        // Funding must leave both pre-existing balances exactly intact.
        // forge-lint: disable-next-line
        if (input.balanceOf(address(this)) != inputBefore) revert BalanceMismatch();
        // forge-lint: disable-next-line
        if (separateCollateral && collateral.balanceOf(address(this)) != collateralBefore) revert BalanceMismatch();
    }

    /// @dev Pulls the funding from the controller and passes exactly the margin to the account.
    function _fund(MarginTypes.Action calldata action, IERC20 input, bytes calldata permitSignature) private {
        if (action.margin == 0) revert ZeroMargin();
        _checkRelayerFee(action.relayerFee, action.margin);
        _pull(input, action, action.margin + action.relayerFee, permitSignature);
        uint256 accountBefore = input.balanceOf(action.account);
        input.safeTransfer(action.account, action.margin);
        // The authorized margin must arrive in full.
        // forge-lint: disable-next-line
        if (input.balanceOf(action.account) - accountBefore != action.margin) revert InexactMarginTransfer();
    }

    /// @dev REDUCE, CLOSE and UNLOOP settle entirely in collateral. Only the accrued protocol fee
    /// may remain above the adapter's starting balance, including after each step of a batch.
    // The batch lock spans each exit. Verify the exact fee delta and minimum proceeds before the next action.
    function _executeExit(MarginTypes.Action calldata action) private returns (uint256 proceeds) {
        IERC20 collateral = IERC20(action.collateral);
        // forge-lint: disable-next-line
        uint256 balanceBefore = collateral.balanceOf(address(this));
        uint256 fee;
        // forge-lint: disable-next-line
        (proceeds, fee) = SealMarginAccount(action.account).execute(action, FEES.publicFeeBps());
        _checkRelayerFee(action.relayerFee, proceeds);
        (bool covered, uint256 required) = MarginTypes.coversExitMinimum(action, proceeds, fee);
        // forge-lint: disable-next-line
        if (!covered) revert InsufficientProceeds(proceeds, required);
        if (fee != 0) {
            protocolFees[collateral] += fee;
            // forge-lint: disable-next-line
            emit ProtocolFeeAccrued(address(collateral), fee);
        }
        _pay(collateral, action.relayer, action.relayerFee);
        MarginTypes.payProceeds(collateral, action.controller, proceeds - action.relayerFee - fee, action.minAssetsOut);
        // forge-lint: disable-next-line
        if (collateral.balanceOf(address(this)) != balanceBefore + fee) revert BalanceMismatch();
    }

    /// @dev Pull funding from the authorizing controller. A permit may have been consumed
    /// by another transaction, so the allowance check remains authoritative.
    function _pull(
        IERC20 token,
        MarginTypes.Action calldata action,
        uint256 amount,
        bytes calldata permitSignature
    ) private {
        if (permitSignature.length != 0) {
            if (permitSignature.length != SIGNATURE_BYTES) {
                revert InvalidPermitLength(permitSignature.length);
            }
            bytes32 r = bytes32(permitSignature[:32]);
            bytes32 s = bytes32(permitSignature[32:64]);
            uint8 v = uint8(permitSignature[64]);
            // The adapter lock spans permit and collection of the signed amount.
            // forge-lint: disable-next-item
            try IERC20Permit(address(token))
                .permit(action.controller, address(this), amount, action.deadline, v, r, s) {}
                catch {}
        }
        if (token.allowance(action.controller, address(this)) < amount) revert InsufficientAllowance();
        uint256 balanceBefore = token.balanceOf(address(this));
        // The controller either called execute directly or signed the action including both margin and fee.
        // forge-lint: disable-next-line
        token.safeTransferFrom(action.controller, address(this), amount);
        uint256 received = token.balanceOf(address(this)) - balanceBefore;
        if (received != amount) revert InexactPull(received);
    }

    function _pay(IERC20 token, address to, uint256 amount) private {
        if (amount != 0) token.safeTransfer(to, amount);
    }

    function _checkRelayerFee(uint256 fee, uint256 gross) private pure {
        uint256 maximum = gross / MarginConstants.RELAYER_FEE_DIVISOR;
        // An excessive fee invalidates the signed batch.
        // forge-lint: disable-next-line
        if (fee > maximum) revert RelayerFeeTooHigh(fee, maximum);
    }

    // --- Validation and authorization ---

    // All exits belong to one account and must execute atomically in signed order.
    function _validateBatchAction(
        MarginTypes.Action calldata action,
        address account,
        address controller
    ) private view {
        if (action.account != account || action.controller != controller) {
            // forge-lint: disable-next-line
            revert BatchAccountMismatch();
        }
        if (action.operation != MarginTypes.Operation.REDUCE && action.operation != MarginTypes.Operation.CLOSE) {
            // forge-lint: disable-next-line
            revert BatchOperationNotAllowed(action.operation);
        }
        // forge-lint: disable-next-line
        if (action.margin != 0) revert UnexpectedMargin();
        _validateAction(action);
    }

    /// @dev Single actions check funding after authorization. Batch exits reject margin first.
    // Every action must satisfy its own signed deadline and terms, including in an atomic batch.
    function _validateAction(MarginTypes.Action calldata action) private view {
        // forge-lint: disable-next-line
        if (block.timestamp > action.deadline) revert ActionExpired();
        // forge-lint: disable-next-line
        if (action.controller == address(0)) revert ZeroController();
        // forge-lint: disable-next-line
        if (action.collateral == action.debt) revert SameAsset();
        if (
            action.operation == MarginTypes.Operation.SHIELD
                || action.operation == MarginTypes.Operation.WITHDRAW_PENDING
        ) {
            // forge-lint: disable-next-line
            revert UnsupportedOperation(action.operation);
        }
        // forge-lint: disable-next-item
        if (
            action.pendingShield || action.payoutRecipient != address(0) || action.outputPrecommitment != 0
                || action.refundPrecommitment != 0 || action.minSharesOut != 0 || action.minRefundShares != 0
                || action.recoveryHash != bytes32(0) || action.settlementPosition != address(0)
        ) revert PrivateFieldSet();
        if (action.relayer == address(0) ? action.relayerFee != 0 : msg.sender != action.relayer) {
            // forge-lint: disable-next-line
            revert UnauthorizedRelayer();
        }
        _checkReserves(action.collateral, action.debt);
    }

    // Validate both reserves for each market in the bounded batch. An unlisted market fails the batch.
    function _checkReserves(address collateral, address debt) private view {
        // forge-lint: disable-next-line
        if (AAVE.getReserveData(collateral).aTokenAddress == address(0)) revert UnlistedReserve(collateral);
        // forge-lint: disable-next-line
        if (AAVE.getReserveData(debt).variableDebtTokenAddress == address(0)) revert UnlistedReserve(debt);
    }

    function _authorize(MarginTypes.Action calldata action, bytes calldata signature) private view {
        if (signature.length == 0) {
            if (msg.sender != action.controller) revert Unauthorized();
        } else if (!_validSignature(action.controller, actionHash(action), signature)) {
            revert InvalidSignature();
        }
    }

    function _authorizeBatch(
        MarginTypes.Action[] calldata actions,
        address controller,
        bytes calldata signature
    ) private view {
        if (signature.length == 0) {
            if (msg.sender != controller) revert Unauthorized();
        } else if (!_validSignature(controller, batchHash(actions), signature)) {
            revert InvalidSignature();
        }
    }

    /// @dev Try ECDSA first. Only a contract signer can fall back to ERC-1271.
    function _validSignature(address signer, bytes32 digest, bytes calldata signature) private view returns (bool) {
        (address recovered, ECDSA.RecoverError failure,) = ECDSA.tryRecover(digest, signature);
        if (failure == ECDSA.RecoverError.NoError && recovered == signer) return true;
        if (signer.code.length == 0) return false;
        (bool success, bytes memory result) =
            signer.staticcall(abi.encodeCall(IERC1271.isValidSignature, (digest, signature)));
        return
            success && result.length >= 32
                && abi.decode(result, (bytes32)) == bytes32(IERC1271.isValidSignature.selector);
    }

    // --- Accounts and markets ---

    /// @dev Both creation paths initialize the clone before announcing the position.
    /// The caller records the first market and emits events in the order specific to that path.
    function _createAccount(
        address controller,
        bytes32 salt,
        address collateral,
        address debt,
        uint24 poolFee
    ) private returns (address account) {
        account = Clones.cloneDeterministic(IMPLEMENTATION, MarginTypes.accountSalt(controller, salt));
        isAccount[account] = true;
        // The adapter lock spans clone creation and initialization.
        // forge-lint: disable-next-line
        SealMarginAccount(account).initialize(controller, IERC20(collateral), IERC20(debt), poolFee);
    }

    /// @dev Only OPEN and LOOP may create an account or register a new market.
    function _prepareMarket(MarginTypes.Action calldata action) private {
        if (!isAccount[action.account]) {
            if (!MarginTypes.opens(action.operation)) revert UnknownAccount(action.account);
            if (action.nonce != 0) revert NewAccountNonce();
            if (action.salt == bytes32(0)) revert ZeroSalt();
            if (action.account != accountFor(action.controller, action.salt)) revert AccountAddressMismatch();
            address account =
                _createAccount(action.controller, action.salt, action.collateral, action.debt, action.poolFee);
            // Announce the initialized account before its first market, under the execution lock.
            // forge-lint: disable-next-line
            emit PositionOpened(account, action.controller, action.salt);
        } else if (SealMarginAccount(action.account).controller() != action.controller) {
            revert WrongController();
        }

        (bytes32 market, bytes32 pair) = _marketKeys(action.collateral, action.debt, action.poolFee);
        if (MarginTypes.opens(action.operation) && !markets[action.account][market]) {
            markets[action.account][market] = true;
            pairs[action.account][pair] = true;
            // The lock is held until the new market and its first action both succeed.
            // forge-lint: disable-next-line
            emit MarketAdded(action.account, action.collateral, action.debt, action.poolFee);
        } else {
            _requirePair(action.account, pair);
        }
    }

    function _requirePair(address account, bytes32 pair) private view {
        // An unregistered pair invalidates the entire signed batch.
        // forge-lint: disable-next-line
        if (!pairs[account][pair]) revert UnknownMarket();
    }

    /// @dev The market includes the swap fee tier. The pair also authorizes exits through another tier.
    function _marketKeys(
        address collateral,
        address debt,
        uint24 poolFee
    ) private pure returns (bytes32 market, bytes32 pair) {
        // forge-lint: disable-next-line(asm-keccak256)
        market = keccak256(abi.encode(collateral, debt, poolFee));
        pair = _pairKey(collateral, debt);
    }

    function _pairKey(address collateral, address debt) private pure returns (bytes32) {
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(abi.encode(collateral, debt));
    }

    function _requireCode(address target) private view {
        if (target.code.length == 0) revert MissingCode(target);
    }
}
