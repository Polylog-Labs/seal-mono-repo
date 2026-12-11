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

/// @notice Wallet-funded Aave margin. Never calls the privacy pool or accepts proofs.
/// @dev Separate immutable account implementation: public/private accounts cannot be mixed.
/// The controller either sends the transaction itself (empty signature) or signs the EIP-712
/// `MarginAction` for anyone to submit. EOA and ERC-1271 controllers are supported. A nonzero
/// relayer fee is paid only to the bound relayer, from pulled funding or released proceeds.
/// LOOP pulls its WETH margin like REPAY pulls debt; UNLOOP pays released wstETH like CLOSE.
/// Funding is pulled exactly and passed on in the same call; the adapter grants no allowance.
contract SealPublicMarginAdapter is ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    uint256 private constant SIGNATURE_BYTES = 65;

    /// @notice Deployment identity only; no calls or approvals go to this address.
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
    /// @notice Token pairs an account has opened, whatever the fee tier. An exit may route through
    /// any tier of an opened pair, so liquidity leaving one pool cannot trap a position.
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
    /// @notice A private-settlement field is set: a precommitment, minimum shares, recovery hash, payout
    /// recipient, pending shield or settlement position.
    error PrivateFieldSet();
    /// @notice A nonzero relayer fee is payable only to the named relayer, which must submit the action.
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

    /// @notice A controller's revision advanced.
    /// @param controller The controller.
    /// @param revision Its new revision.
    event ControllerRevisionAdvanced(address indexed controller, uint256 revision);
    /// @notice A closing fee accrued.
    /// @param asset The collateral token.
    /// @param amount The fee.
    event ProtocolFeeAccrued(address indexed asset, uint256 amount);
    /// @notice Accrued closing fees were paid to the fee policy's pool manager.
    /// @param asset The collateral token.
    /// @param poolManager The receiver.
    /// @param amount The amount paid.
    event ProtocolFeesClaimed(address indexed asset, address indexed poolManager, uint256 amount);
    /// @notice A margin account was created.
    /// @param account The account.
    /// @param controller Its controller.
    /// @param salt The controller's salt.
    event PositionOpened(address indexed account, address indexed controller, bytes32 salt);
    /// @notice A market was opened on an account.
    /// @param account The account.
    /// @param collateral The market's collateral.
    /// @param debt The market's debt asset.
    /// @param poolFee The market's Uniswap V3 fee tier.
    event MarketAdded(address indexed account, address collateral, address debt, uint24 poolFee);
    /// @notice An action ran.
    /// @param account The account.
    /// @param operation The `MarginTypes.Operation`.
    /// @param nonce The action's nonce.
    /// @param proceeds Collateral the action released, before fees.
    event MarginExecuted(address indexed account, uint8 operation, uint256 nonce, uint256 proceeds);

    /// @param pool The SEAL pool this deployment belongs to; identity only.
    /// @param aave The Aave V3 pool.
    /// @param factory The Uniswap V3 factory.
    /// @param fees The closing-fee policy.
    /// @param weth Lido staking route for LOOP: WETH and wstETH, or both zero where Lido is absent.
    /// @param wstETH Lido's wstETH, or zero together with `weth`.
    constructor(
        address pool,
        IMarginAave aave,
        IUniswapV3Factory factory,
        MarginFees fees,
        IMarginWETH weth,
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

    /// @notice Pay only accrued closing fees to the immutable fee policy's pool manager.
    /// @dev Permissionless trigger; unrelated balances stay untouched. A failed transfer rolls back the ledger.
    /// @param asset Collateral token in which closing fees accrued.
    /// @return amount Collected token base units; zero when no fees are pending.
    function claimFees(IERC20 asset) external nonReentrant returns (uint256 amount) {
        amount = protocolFees[asset];
        delete protocolFees[asset];
        address poolManager = FEES.POOL_MANAGER();
        if (amount != 0) asset.safeTransfer(poolManager, amount);
        emit ProtocolFeesClaimed(address(asset), poolManager, amount);
    }

    /// @notice The account a controller's `salt` creates.
    /// @param controller The account's controller.
    /// @param salt The controller's salt.
    /// @return The account address.
    function accountFor(address controller, bytes32 salt) public view returns (address) {
        return
            Clones.predictDeterministicAddress(IMPLEMENTATION, keccak256(abi.encode(controller, salt)), address(this));
    }

    /// @notice EIP-712 digest a controller signs for relayed (gasless) execution.
    /// @param a The action.
    /// @return The digest.
    function actionHash(MarginTypes.Action calldata a) public view returns (bytes32) {
        return _hashTypedDataV4(MarginTypes.hash(a));
    }

    /// @notice Optional separate creation. Opening a trade can also create its account atomically.
    /// @param salt The caller's salt; nonzero.
    /// @param collateral Collateral of the first market.
    /// @param debt Debt asset of the first market.
    /// @param poolFee Uniswap V3 fee tier of the first market.
    /// @return account The new account, controlled by the caller.
    function createAccount(
        bytes32 salt,
        address collateral,
        address debt,
        uint24 poolFee
    ) external nonReentrant returns (address account) {
        if (salt == bytes32(0)) revert ZeroSalt();
        if (collateral == debt) revert SameAsset();
        _checkReserves(collateral, debt);
        account = Clones.cloneDeterministic(IMPLEMENTATION, keccak256(abi.encode(msg.sender, salt)));
        isAccount[account] = true;
        SealMarginAccount(account).initialize(msg.sender, IERC20(collateral), IERC20(debt), poolFee);
        markets[account][keccak256(abi.encode(collateral, debt, poolFee))] = true;
        pairs[account][keccak256(abi.encode(collateral, debt))] = true;
        emit PositionOpened(account, msg.sender, salt);
        emit MarketAdded(account, collateral, debt, poolFee);
        _advanceController(msg.sender);
    }

    /// @notice Run one action, sent by its controller or signed by it.
    /// @param a The action.
    /// @param signature Empty when the controller submits; otherwise the controller's EIP-712 signature.
    /// @param permitSignature Optional 65-byte EIP-2612 permit for `margin + relayerFee`
    /// with the action deadline. A failed permit (for example, already used) falls back to allowance.
    /// @return proceeds Collateral the action released, before fees.
    function execute(
        MarginTypes.Action calldata a,
        bytes calldata signature,
        bytes calldata permitSignature
    ) external nonReentrant returns (uint256 proceeds) {
        _validate(a);
        _authorize(a, signature);
        _account(a);
        if (MarginTypes.funded(a.operation)) {
            proceeds = _executeFunded(a, permitSignature);
        } else {
            if (a.margin != 0) revert UnexpectedMargin();
            if (permitSignature.length != 0) revert UnexpectedPermit();
            proceeds = _executeExit(a);
        }
        emit MarginExecuted(a.account, uint8(a.operation), a.nonce, proceeds);
        _advanceController(a.controller);
    }

    /// @notice EIP-712 digest of an ordered `MarginBatch` for relayed execution.
    /// @param actions The batch, in order.
    /// @return The digest.
    function batchHash(MarginTypes.Action[] calldata actions) public view returns (bytes32) {
        return _hashTypedDataV4(MarginTypes.hashBatch(actions));
    }

    /// @notice Atomically run several REDUCE/CLOSE actions on one account, for example closing every
    /// market of a cross-margin account in one transaction. The controller sends it (empty signature)
    /// or signs the ordered list once. Any failing step reverts the whole batch.
    /// @param actions The steps, in order, on one account.
    /// @param signature Empty when the controller submits; otherwise its signature over `batchHash(actions)`.
    /// @return proceeds Collateral each step released, before fees.
    function executeBatch(
        MarginTypes.Action[] calldata actions,
        bytes calldata signature
    ) external nonReentrant returns (uint256[] memory proceeds) {
        uint256 count = actions.length;
        if (count == 0 || count > MarginTypes.MAX_BATCH_ACTIONS) revert InvalidBatchSize(count);
        address account = actions[0].account;
        address controller = actions[0].controller;
        if (signature.length == 0) {
            if (msg.sender != controller) revert Unauthorized();
        } else if (!_validSignature(controller, batchHash(actions), signature)) {
            revert InvalidSignature();
        }
        if (!isAccount[account]) revert UnknownAccount(account);
        proceeds = new uint256[](count);
        for (uint256 i; i < count; ++i) {
            MarginTypes.Action calldata a = actions[i];
            if (a.account != account || a.controller != controller) revert BatchAccountMismatch();
            if (a.operation != MarginTypes.Operation.REDUCE && a.operation != MarginTypes.Operation.CLOSE) {
                revert BatchOperationNotAllowed(a.operation);
            }
            if (a.margin != 0) revert UnexpectedMargin();
            _validate(a);
            _account(a);
            proceeds[i] = _executeExit(a);
            emit MarginExecuted(account, uint8(a.operation), a.nonce, proceeds[i]);
        }
        _advanceController(controller);
    }

    function _advanceController(address controller) private {
        emit ControllerRevisionAdvanced(controller, ++controllerRevision[controller]);
    }

    /// @dev Funded actions pay no protocol fee. Refund only input received during this action.
    /// REPAY and LOOP use debt as input, so the adapter must also protect its collateral balance.
    function _executeFunded(
        MarginTypes.Action calldata a,
        bytes calldata permitSignature
    ) private returns (uint256 proceeds) {
        if (a.maxProtocolFee != 0) revert UnexpectedProtocolFee();
        IERC20 input = IERC20(MarginTypes.input(a));
        IERC20 collateral = IERC20(a.collateral);
        uint256 inputBefore = input.balanceOf(address(this));
        bool separateCollateral = address(input) != a.collateral;
        uint256 collateralBefore;
        if (separateCollateral) collateralBefore = collateral.balanceOf(address(this));

        _fund(a, input, permitSignature);
        uint256 fee;
        (proceeds, fee) = SealMarginAccount(a.account).execute(a, 0);
        if (fee != 0) revert UnexpectedProtocolFee();
        _pay(input, a.relayer, a.relayerFee);
        _pay(input, a.controller, input.balanceOf(address(this)) - inputBefore);

        if (input.balanceOf(address(this)) != inputBefore) revert BalanceMismatch();
        if (separateCollateral && collateral.balanceOf(address(this)) != collateralBefore) revert BalanceMismatch();
    }

    /// @dev Pulls the funding from the controller and passes exactly the margin to the account.
    function _fund(MarginTypes.Action calldata a, IERC20 input, bytes calldata permitSignature) private {
        if (a.margin == 0) revert ZeroMargin();
        uint256 maxRelayerFee = a.margin / MarginConstants.RELAYER_FEE_DIVISOR;
        if (a.relayerFee > maxRelayerFee) revert RelayerFeeTooHigh(a.relayerFee, maxRelayerFee);
        _pull(input, a, a.margin + a.relayerFee, permitSignature);
        uint256 accountBefore = input.balanceOf(a.account);
        input.safeTransfer(a.account, a.margin);
        if (input.balanceOf(a.account) - accountBefore != a.margin) revert InexactMarginTransfer();
    }

    /// @dev REDUCE, CLOSE and UNLOOP settle entirely in collateral. Only the accrued protocol fee
    /// may remain above the adapter's starting balance, including after each step of a batch.
    function _executeExit(MarginTypes.Action calldata a) private returns (uint256 proceeds) {
        IERC20 collateral = IERC20(a.collateral);
        uint256 balanceBefore = collateral.balanceOf(address(this));
        uint256 fee;
        (proceeds, fee) = SealMarginAccount(a.account).execute(a, FEES.publicFeeBps());
        if (fee != 0) {
            protocolFees[collateral] += fee;
            emit ProtocolFeeAccrued(address(collateral), fee);
        }
        uint256 maxRelayerFee = proceeds / MarginConstants.RELAYER_FEE_DIVISOR;
        if (a.relayerFee > maxRelayerFee) revert RelayerFeeTooHigh(a.relayerFee, maxRelayerFee);
        (bool covered, uint256 required) = MarginTypes.coversExitMinimum(a, proceeds, fee);
        if (!covered) revert InsufficientProceeds(proceeds, required);
        _pay(collateral, a.relayer, a.relayerFee);
        MarginTypes.payProceeds(collateral, a.controller, proceeds - a.relayerFee - fee, a.minAssetsOut);
        if (collateral.balanceOf(address(this)) != balanceBefore + fee) revert BalanceMismatch();
    }

    /// @dev Checks every signed field the adapter interprets, before any account call.
    function _validate(MarginTypes.Action calldata a) private view {
        if (block.timestamp > a.deadline) revert ActionExpired();
        if (a.controller == address(0)) revert ZeroController();
        if (a.collateral == a.debt) revert SameAsset();
        if (a.operation == MarginTypes.Operation.SHIELD || a.operation == MarginTypes.Operation.WITHDRAW_PENDING) {
            revert UnsupportedOperation(a.operation);
        }
        if (
            a.pendingShield || a.payoutRecipient != address(0) || a.outputPrecommitment != 0
                || a.refundPrecommitment != 0 || a.minSharesOut != 0 || a.minRefundShares != 0
                || a.recoveryHash != bytes32(0) || a.settlementPosition != address(0)
        ) revert PrivateFieldSet();
        if (a.relayerFee != 0 && (a.relayer == address(0) || msg.sender != a.relayer)) revert UnauthorizedRelayer();
        _checkReserves(a.collateral, a.debt);
    }

    function _checkReserves(address collateral, address debt) private view {
        if (AAVE.getReserveData(collateral).aTokenAddress == address(0)) revert UnlistedReserve(collateral);
        if (AAVE.getReserveData(debt).variableDebtTokenAddress == address(0)) revert UnlistedReserve(debt);
    }

    function _authorize(MarginTypes.Action calldata a, bytes calldata signature) private view {
        if (signature.length == 0) {
            if (msg.sender != a.controller) revert Unauthorized();
        } else if (!_validSignature(a.controller, actionHash(a), signature)) {
            revert InvalidSignature();
        }
    }

    /// @dev ECDSA first, then ERC-1271 for smart-account controllers (same order as OpenZeppelin's
    /// SignatureChecker, inlined to keep the vendored-library warning allowlist unchanged).
    function _validSignature(address signer, bytes32 digest, bytes calldata signature) private view returns (bool) {
        (address recovered, ECDSA.RecoverError failure,) = ECDSA.tryRecover(digest, signature);
        if (failure == ECDSA.RecoverError.NoError && recovered == signer) return true;
        if (signer.code.length == 0) return false;
        (bool ok, bytes memory result) =
            signer.staticcall(abi.encodeCall(IERC1271.isValidSignature, (digest, signature)));
        return ok && result.length >= 32 && abi.decode(result, (bytes32)) == bytes32(IERC1271.isValidSignature.selector);
    }

    /// @dev Creates the account on its first OPEN or LOOP and registers the market an opening names.
    function _account(MarginTypes.Action calldata a) private {
        if (!isAccount[a.account]) {
            if (!MarginTypes.opens(a.operation)) revert UnknownAccount(a.account);
            if (a.nonce != 0) revert NewAccountNonce();
            if (a.salt == bytes32(0)) revert ZeroSalt();
            if (a.account != accountFor(a.controller, a.salt)) revert AccountAddressMismatch();
            address account = Clones.cloneDeterministic(IMPLEMENTATION, keccak256(abi.encode(a.controller, a.salt)));
            isAccount[account] = true;
            SealMarginAccount(account).initialize(a.controller, IERC20(a.collateral), IERC20(a.debt), a.poolFee);
            emit PositionOpened(account, a.controller, a.salt);
        } else if (SealMarginAccount(a.account).controller() != a.controller) {
            revert WrongController();
        }
        bytes32 market = keccak256(abi.encode(a.collateral, a.debt, a.poolFee));
        bytes32 pair = keccak256(abi.encode(a.collateral, a.debt));
        if (MarginTypes.opens(a.operation) && !markets[a.account][market]) {
            markets[a.account][market] = true;
            pairs[a.account][pair] = true;
            emit MarketAdded(a.account, a.collateral, a.debt, a.poolFee);
        } else if (!pairs[a.account][pair]) {
            revert UnknownMarket();
        }
    }

    /// @dev Funding always comes from the authorizing controller, never from the submitter.
    function _pull(
        IERC20 token,
        MarginTypes.Action calldata a,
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
            // A third party may have submitted this permit already; the allowance check decides.
            try IERC20Permit(address(token)).permit(a.controller, address(this), amount, a.deadline, v, r, s) {}
                catch {}
        }
        if (token.allowance(a.controller, address(this)) < amount) revert InsufficientAllowance();
        uint256 beforeBalance = token.balanceOf(address(this));
        token.safeTransferFrom(a.controller, address(this), amount);
        uint256 received = token.balanceOf(address(this)) - beforeBalance;
        if (received != amount) revert InexactPull(received);
    }

    function _pay(IERC20 token, address to, uint256 amount) private {
        if (amount != 0) token.safeTransfer(to, amount);
    }

    function _requireCode(address target) private view {
        if (target.code.length == 0) revert MissingCode(target);
    }
}
