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

import {Clones} from "@oz/proxy/Clones.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@oz/utils/ReentrancyGuard.sol";
import {ECDSA} from "@oz/utils/cryptography/ECDSA.sol";
import {EIP712} from "@oz/utils/cryptography/EIP712.sol";
import {Position} from "../seal/libraries/Position.sol";
import {IWETH, SealPool} from "../seal/pool/SealPool.sol";
import {TransactPV} from "../seal/verifiers/TransactPV.sol";
import {IUniswapV3Factory} from "./IMarginSwap.sol";
import {MarginConstants} from "./MarginConstants.sol";
import {MarginFees} from "./MarginFees.sol";
import {IMarginAave, IMarginWETH, MarginTypes} from "./MarginTypes.sol";
import {SealMarginAccount} from "./SealMarginAccount.sol";

/// @notice Fund an isolated Aave position with SEAL notes and return proceeds to private notes.
/// @dev Only the pool spend is private. The controller, account, balances, trades and fees are public.
/// Each clone keeps one collateral and debt pair. Exit routes may use a different Uniswap fee tier.
contract SealPoolMarginAdapter is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice A pool spend bound to this adapter and the controller's signed action.
    struct Spend {
        bytes proof;
        uint256[76] pv;
        bytes32 memoHash;
        bytes32 hint;
    }

    /// @notice A controller's request to stop counting `asset` as its account's Aave collateral.
    struct DisableCollateral {
        address account;
        address controller;
        bytes32 salt;
        address asset;
        uint256 deadline;
    }

    /// @dev EIP-712 type hash of `DisableCollateral`, signed under the same domain as `MarginAction`.
    bytes32 private constant DISABLE_COLLATERAL_TYPEHASH =
        keccak256("DisableCollateral(address account,address controller,bytes32 salt,address asset,uint256 deadline)");

    SealPool public immutable POOL;
    MarginFees public immutable FEES;
    address public immutable IMPLEMENTATION;
    IWETH private immutable weth;

    /// @notice Only fees collected on collateral withdrawals can be claimed.
    mapping(IERC20 => uint256) public protocolFees;

    error InvalidDependency();
    error InvalidAction();
    error InvalidController();
    error InvalidAccount();
    error InvalidSettlement();
    error InvalidFunding();
    error InvalidRelayer();
    error InexactTransfer();
    error BelowMinimum();

    /// @notice The controller and salt identify the new account for recovery.
    event PositionOpened(address indexed account, address indexed controller, bytes32 indexed salt);
    /// @notice The commitment is zero if this step produced no new deposit.
    event Executed(address indexed account, MarginTypes.Operation operation, uint256 nonce, bytes32 commitment);
    event ProtocolFeeAccrued(address indexed token, uint256 amount);
    event ProtocolFeesClaimed(address indexed token, uint256 amount);
    event CollateralDisabled(address indexed account, address indexed asset);

    /// @param wstEth Lido's wstETH, or zero to disable staked loops.
    constructor(
        SealPool pool,
        IMarginAave aave,
        IUniswapV3Factory factory,
        MarginFees fees,
        IERC20 wstEth
    ) EIP712("SEAL Pool Margin", "1") {
        if (
            address(pool).code.length == 0 || address(aave).code.length == 0 || address(factory).code.length == 0
                || address(fees).code.length == 0 || (address(wstEth) != address(0) && address(wstEth).code.length == 0)
        ) revert InvalidDependency();
        POOL = pool;
        FEES = fees;
        weth = pool.weth();
        IMarginWETH stakingWeth = IMarginWETH(address(wstEth) == address(0) ? address(0) : address(weth));
        IMPLEMENTATION = address(new SealMarginAccount(aave, factory, stakingWeth, wstEth));
    }

    receive() external payable {
        if (msg.sender != address(POOL) && msg.sender != address(weth)) revert InvalidFunding();
    }

    /// @notice Predict the clone created by the first successful funding action.
    function accountFor(address controller, bytes32 salt) public view returns (address) {
        return
            Clones.predictDeterministicAddress(IMPLEMENTATION, MarginTypes.accountSalt(controller, salt), address(this));
    }

    /// @notice The same digest is signed by the controller and bound by the funding proof.
    function actionHash(MarginTypes.Action calldata a) public view returns (bytes32) {
        return _hashTypedDataV4(MarginTypes.hash(a));
    }

    /// @notice The digest the controller signs for `disableCollateral`.
    function disableCollateralHash(DisableCollateral calldata request) public view returns (bytes32) {
        // forge-lint: disable-next-line(asm-keccak256)
        return _hashTypedDataV4(keccak256(abi.encode(DISABLE_COLLATERAL_TYPEHASH, request)));
    }

    /// @notice Fund an OPEN, LOOP, ADD_COLLATERAL or REPAY action from an idle or Aave note.
    /// @dev A new account uses the first nullifier as its salt. Failure rolls back the pool spend.
    /// @return commitment Idle note for excess funding or overpayment, or zero if fully spent.
    function fund(
        MarginTypes.Action calldata a,
        bytes calldata signature,
        Spend calldata spend
    ) external nonReentrant returns (bytes32 commitment) {
        MarginTypes.Action calldata action = a;
        bytes32 digest = _authorizeFunding(action, signature);
        IERC20 input = IERC20(MarginTypes.input(action));
        _checkSettlement(action, address(input));
        if (action.account.code.length == 0) {
            if (action.salt != TransactPV.nullifier(spend.pv, 0)) revert InvalidAccount();
            _open(action);
        }

        uint256 balanceBefore = input.balanceOf(address(this));
        _withdraw(action, spend, digest, input);
        _fundAccount(action, input, balanceBefore);
        // Only exits can release collateral or charge a closing fee.
        (uint256 released, uint256 fee) = SealMarginAccount(action.account).execute(action, 0);
        if (released != 0 || fee != 0) revert InvalidFunding();

        uint256 refund = input.balanceOf(address(this)) - balanceBefore;
        commitment = _credit(action, input, refund, action.refundPrecommitment, action.minRefundShares);
        // Refund all unused funding while preserving pre-existing balances.
        // forge-lint: disable-next-line
        if (input.balanceOf(address(this)) != balanceBefore) revert InexactTransfer();
        // The lock covers the deposit that supplies the emitted commitment.
        // forge-lint: disable-next-line
        emit Executed(action.account, action.operation, action.nonce, commitment);
    }

    /// @notice Settle an exit or shield previously deferred proceeds. Wallet payouts are disabled.
    /// @dev Only CLOSE may retain proceeds in the account for a later SHIELD.
    function settle(
        MarginTypes.Action calldata a,
        bytes calldata signature
    ) external nonReentrant returns (bytes32 commitment) {
        MarginTypes.Action calldata action = a;
        _authorizeExit(action, signature);
        IERC20 token = IERC20(action.collateral);
        uint256 balanceBefore = token.balanceOf(address(this));
        (uint256 gross, uint256 fee) = SealMarginAccount(action.account).execute(action, FEES.privateFeeBps());

        _settleFees(action, token, gross, fee);
        if (!action.pendingShield) {
            commitment = _credit(
                action, token, gross - fee - action.relayerFee, action.outputPrecommitment, action.minSharesOut
            );
        }
        // Only the newly accrued fee may remain after settlement.
        // forge-lint: disable-next-line
        if (token.balanceOf(address(this)) != balanceBefore + fee) revert InexactTransfer();
        // The lock covers the deposit that supplies the emitted commitment.
        // forge-lint: disable-next-line
        emit Executed(action.account, action.operation, action.nonce, commitment);
    }

    /// @notice Stop counting an asset that somebody else supplied for the account as its Aave collateral.
    /// @dev Anyone may submit the controller's signature. The request moves no funds, and repeating it
    /// changes nothing. The account keeps its own collateral counted.
    function disableCollateral(DisableCollateral calldata request, bytes calldata signature) external nonReentrant {
        // The controller signs the last permitted block time.
        // forge-lint: disable-next-line
        if (block.timestamp > request.deadline) revert InvalidAction();
        if (ECDSA.recover(disableCollateralHash(request), signature) != request.controller) revert InvalidController();
        if (request.account != accountFor(request.controller, request.salt) || request.account.code.length == 0) {
            revert InvalidAccount();
        }
        SealMarginAccount(request.account).disableCollateral(request.asset);
        // The adapter lock spans the account call and the event.
        // forge-lint: disable-next-line
        emit CollateralDisabled(request.account, request.asset);
    }

    /// @notice Permissionless payout to the fee policy's immutable manager.
    function claimFees(IERC20 token) external nonReentrant returns (uint256 amount) {
        amount = protocolFees[token];
        delete protocolFees[token];
        if (amount != 0) token.safeTransfer(FEES.POOL_MANAGER(), amount);
        emit ProtocolFeesClaimed(address(token), amount);
    }

    // --- Authorization ---

    function _authorizeFunding(
        MarginTypes.Action calldata action,
        bytes calldata signature
    ) private view returns (bytes32) {
        if (!MarginTypes.funded(action.operation)) revert InvalidAction();
        if (action.margin == 0) revert InvalidAction();
        if (action.maxProtocolFee != 0 || action.pendingShield) revert InvalidAction();
        if (action.outputPrecommitment != 0 || action.minSharesOut != 0) revert InvalidAction();

        uint256 maxRelayerFee = action.margin / MarginConstants.RELAYER_FEE_DIVISOR;
        if (action.relayerFee > maxRelayerFee) revert InvalidRelayer();
        return _authorize(action, signature);
    }

    function _authorizeExit(MarginTypes.Action calldata action, bytes calldata signature) private view {
        if (MarginTypes.funded(action.operation)) revert InvalidAction();
        if (action.operation == MarginTypes.Operation.WITHDRAW_PENDING) revert InvalidAction();
        if (action.margin != 0) revert InvalidAction();
        if (action.refundPrecommitment != 0 || action.minRefundShares != 0) revert InvalidAction();

        _authorize(action, signature);
        if (action.pendingShield) _checkDeferredSettlement(action);
        else _checkSettlement(action, action.collateral);
    }

    /// @dev A deferred close leaves proceeds in the account. The later SHIELD supplies the deposit terms.
    function _checkDeferredSettlement(MarginTypes.Action calldata action) private pure {
        if (action.operation != MarginTypes.Operation.CLOSE) revert InvalidSettlement();
        if (action.outputPrecommitment != 0 || action.minSharesOut != 0) revert InvalidSettlement();
        if (action.recoveryHash != 0 || action.settlementPosition != address(0)) revert InvalidSettlement();
    }

    function _authorize(
        MarginTypes.Action calldata action,
        bytes calldata signature
    ) private view returns (bytes32 digest) {
        // The controller signs the last permitted block time.
        // forge-lint: disable-next-item
        if (
            action.collateral == action.debt || action.payoutRecipient != address(0)
                || block.timestamp > action.deadline
        ) {
            revert InvalidAction();
        }
        bool partialUnloop = action.operation == MarginTypes.Operation.UNLOOP && action.flashAmount != 0;
        if (
            action.minHealthFactor <= 1e18
                && (MarginTypes.opens(action.operation)
                    || action.operation == MarginTypes.Operation.REDUCE
                    || partialUnloop)
        ) revert InvalidAction();
        // A sponsor is the only allowed sender even when it is paid separately in USDC.
        if (action.relayer == address(0) ? action.relayerFee != 0 : msg.sender != action.relayer) {
            revert InvalidRelayer();
        }
        digest = actionHash(action);
        if (ECDSA.recover(digest, signature) != action.controller) revert InvalidController();
        if (action.account != accountFor(action.controller, action.salt)) revert InvalidAccount();
        if (action.account.code.length == 0) {
            if (!MarginTypes.opens(action.operation) || action.nonce != 0) revert InvalidAccount();
        } else {
            SealMarginAccount account = SealMarginAccount(action.account);
            if (
                action.collateral != address(account.collateral()) || action.debt != address(account.debt())
                    || action.nonce != account.nonce()
            ) revert InvalidAccount();
        }
    }

    // --- Funding ---

    function _open(MarginTypes.Action calldata action) private {
        IMarginAave aave = SealMarginAccount(IMPLEMENTATION).AAVE();
        if (
            aave.getReserveData(action.collateral).aTokenAddress == address(0)
                || aave.getReserveData(action.debt).variableDebtTokenAddress == address(0)
        ) revert InvalidAccount();
        // Collateral must have an idle settlement route. WETH may settle as native ETH.
        if (
            !POOL.registered(Position.encode(action.collateral, Position.IDLE))
                && (action.collateral != address(weth) || !POOL.registered(0))
        ) {
            revert InvalidSettlement();
        }
        address account =
            Clones.cloneDeterministic(IMPLEMENTATION, MarginTypes.accountSalt(action.controller, action.salt));
        SealMarginAccount(account)
            .initialize(action.controller, IERC20(action.collateral), IERC20(action.debt), action.poolFee);
        if (action.eModeCategory != 0) _prepareEMode(aave, account, action.eModeCategory);
        // The funding lock covers creation and successful initialization of the clone.
        // forge-lint: disable-next-line
        emit PositionOpened(account, action.controller, action.salt);
    }

    /// @dev Only a new clone reaches this point. It has no debt and cannot call disableCollateral before
    /// funding. Clear only collateral that the signed isolated eMode excludes. The clone protects its own
    /// collateral, and any failure rolls back creation and funding together.
    function _prepareEMode(IMarginAave aave, address account, uint8 category) private {
        uint256 flags = aave.getUserConfiguration(account);
        if (flags == 0 || !aave.getIsEModeCategoryIsolated(category)) return;
        uint256 allowed = aave.getEModeCategoryCollateralBitmap(category);
        // The user map has two bits per reserve and the category map has one. At most 128 iterations.
        for (uint16 id = 0; flags != 0; ++id) {
            if (flags & 2 != 0 && allowed & 1 == 0) {
                // Only the fixed Aave pool and the new clone are called, under the funding lock.
                // forge-lint: disable-next-line
                SealMarginAccount(account).disableCollateral(aave.getReserveAddressById(id));
            }
            flags >>= 2;
            allowed >>= 1;
        }
    }

    function _withdraw(MarginTypes.Action calldata action, Spend calldata spend, bytes32 digest, IERC20 input) private {
        address token = Position.token(TransactPV.positionId(spend.pv));
        if ((token == address(0) ? address(weth) : token) != address(input)) revert InvalidFunding();
        uint256 ethBefore = address(this).balance;
        POOL.transactForAction(
            spend.proof,
            spend.pv,
            action.relayer,
            action.relayerFee,
            digest,
            spend.memoHash,
            spend.hint,
            action.deadline
        );
        if (token == address(0)) weth.deposit{value: address(this).balance - ethBefore}();
    }

    /// @dev Existing balances cannot subsidize the action. The account must receive the exact signed margin.
    function _fundAccount(MarginTypes.Action calldata action, IERC20 input, uint256 balanceBefore) private {
        if (input.balanceOf(address(this)) - balanceBefore < action.margin) revert InvalidFunding();
        uint256 accountBefore = input.balanceOf(action.account);
        input.safeTransfer(action.account, action.margin);
        // forge-lint: disable-next-line
        if (input.balanceOf(action.account) - accountBefore != action.margin) revert InexactTransfer();
    }

    // --- Settlement ---

    function _settleFees(MarginTypes.Action calldata action, IERC20 token, uint256 gross, uint256 fee) private {
        if (action.relayerFee > gross / MarginConstants.RELAYER_FEE_DIVISOR) revert InvalidRelayer();
        (bool covered,) = MarginTypes.coversExitMinimum(action, gross, fee);
        if (!covered) revert BelowMinimum();
        if (fee != 0) {
            protocolFees[token] += fee;
            // The settlement lock covers the account call, fee accounting and receipt.
            // forge-lint: disable-next-line
            emit ProtocolFeeAccrued(action.collateral, fee);
        }
        if (action.relayerFee != 0) token.safeTransfer(action.relayer, action.relayerFee);
    }

    function _checkSettlement(MarginTypes.Action calldata action, address asset) private view {
        address token = action.settlementPosition;
        if (
            (token == address(0) ? address(weth) : token) != asset
                || !POOL.registered(Position.encode(token, Position.IDLE))
        ) {
            revert InvalidSettlement();
        }
    }

    /// @dev Only the current balance change may be approved or deposited.
    function _credit(
        MarginTypes.Action calldata action,
        IERC20 asset,
        uint256 amount,
        uint256 precommitment,
        uint256 minimumShares
    ) private returns (bytes32 commitment) {
        // Idle shares equal token base units, so the minimum can be checked before deposit.
        if (amount < minimumShares) revert BelowMinimum();
        if (amount == 0) return bytes32(0);
        if (precommitment == 0 || action.recoveryHash == 0) revert InvalidSettlement();
        uint256 shares;
        if (action.settlementPosition == address(0)) {
            weth.withdraw(amount);
            (commitment, shares) = POOL.deposit{value: amount}(
                address(0), amount, bytes32(precommitment), Position.IDLE, action.recoveryHash
            );
        } else {
            asset.forceApprove(address(POOL), amount);
            (commitment, shares) =
                POOL.deposit(address(asset), amount, bytes32(precommitment), Position.IDLE, action.recoveryHash);
            asset.forceApprove(address(POOL), 0);
        }
        if (shares != amount) revert InexactTransfer();
    }
}
