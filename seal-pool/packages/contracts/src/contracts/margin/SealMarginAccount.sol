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

import {IERC20} from "@oz/interfaces/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {MarginConstants} from "./MarginConstants.sol";
import {MarginLidoStaking} from "./MarginLidoStaking.sol";
import {IMarginAave, IMarginWETH, MarginTypes} from "./MarginTypes.sol";
import {IUniswapV3Factory, IUniswapV3Pool, IUniswapV3SwapCallback} from "./IMarginSwap.sol";

/// @notice Isolate one controller's Aave positions. Only the deploying adapter may authorize actions.
/// @dev Each action sets its transient balances and callback expectations before use. Consume each
/// callback authorization before interacting with another contract and clear allowances after use.
/// Multiple actions may execute on the same account in one transaction.
contract SealMarginAccount is IUniswapV3SwapCallback {
    using SafeERC20 for IERC20;

    /// @notice The account's lending state across all of its markets.
    enum Status {
        UNINITIALIZED,
        OPEN,
        PENDING_SHIELD,
        CLOSED
    }

    /// @dev Fixed by the first successful action, including after an account is closed.
    enum Purpose {
        UNSET,
        TRADING,
        STAKED_LOOP
    }

    /// @dev Loose balances protected from spending by the current action. Funded handlers
    /// subtract only the new margin. Donations and pending proceeds remain protected.
    struct Balances {
        uint256 collateral;
        uint256 debt;
    }

    uint256 private constant MAX_FEE_BPS = MarginConstants.MAX_PROTOCOL_FEE_BPS;
    uint256 private constant VARIABLE_RATE_MODE = 2;
    /// @dev Buffer for variable-debt rounding between the balance read and Aave repayment.
    uint256 private constant CLOSE_DEBT_BUFFER = 2;
    /// @dev Aave's UserConfiguration.BORROWING_MASK. Bit 2i is set while the account borrows reserve i.
    uint256 private constant BORROWING_MASK = 0x5555555555555555555555555555555555555555555555555555555555555555;
    /// @dev Uniswap V3's exclusive TickMath bounds, shifted inward by one unit for swaps.
    uint160 private constant MIN_SQRT_PRICE_LIMIT = 4_295_128_740;
    uint160 private constant MAX_SQRT_PRICE_LIMIT = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341;

    /// @notice The adapter that deployed this implementation, the only caller of `initialize` and `execute`.
    address public immutable ADAPTER;
    /// @notice The Aave V3 pool the account lends and borrows on.
    IMarginAave public immutable AAVE;
    /// @notice The Uniswap V3 factory whose pools the account swaps through.
    IUniswapV3Factory public immutable FACTORY;
    /// @notice WETH debt for staked loops, or zero when staking is disabled.
    IMarginWETH public immutable WETH;
    /// @notice wstETH collateral for staked loops, or zero when staking is disabled.
    IERC20 public immutable WSTETH;
    /// @notice WETH staking route, or zero when staking is disabled.
    MarginLidoStaking public immutable STAKING;
    /// @notice The key that authorizes this account's actions.
    address public controller;
    /// @notice Collateral of the market the latest action selected.
    IERC20 public collateral;
    /// @notice Debt asset of the market the latest action selected.
    IERC20 public debt;
    /// @notice Uniswap V3 fee tier of the market the latest action selected.
    uint24 public poolFee;
    /// @notice The nonce the next action must carry.
    uint256 public nonce;
    /// @notice The account's lending state.
    Status public status;
    /// @notice Pending proceeds for the selected collateral. See `pendingAssetsOf` for other markets.
    uint256 public pendingAssets;
    /// @notice Proceeds retained here for a later SHIELD or WITHDRAW_PENDING, per collateral token.
    mapping(address => uint256) public pendingAssetsOf;
    /// @notice How many collateral tokens have pending proceeds.
    uint256 public pendingAssetCount;
    /// @notice Whether the account trades or runs a staked loop, fixed by its first action.
    Purpose public purpose;

    bool private transient executing;
    /// @dev Nonzero only while waiting for the authorized Aave callback.
    bytes32 private transient activeFlash;
    /// @dev Only this pool may spend the remaining budget in swapInput.
    address private transient swapPool;
    IERC20 private transient swapInput;
    uint256 private transient swapBudget;
    /// @dev Commits to one UNLOOP callback. Ordinary swaps use zero.
    bytes32 private transient swapContext;
    /// @dev Gross withdrawal during this action, before any swap. This is the fee base.
    uint256 private transient withdrawnCollateral;

    /// @notice WETH and wstETH are not both set or both zero.
    error InvalidStakingRoute();
    /// @notice The caller is not `ADAPTER`.
    error Unauthorized();
    /// @notice The account is already initialized, or is the implementation.
    error AlreadyInitialized();
    /// @notice The controller is the zero address.
    error ZeroController();
    /// @notice The collateral and debt asset are the same token.
    error SameAsset();
    /// @notice The account has not been initialized.
    error NotInitialized();
    /// @notice `execute` was entered while an action is executing.
    error AlreadyExecuting();
    /// @notice The closing rate `feeBps` exceeds the protocol ceiling.
    error FeeRateTooHigh(uint256 feeBps);
    /// @notice The action names another account.
    error WrongAccount();
    /// @notice The action names another controller.
    error WrongController();
    /// @notice The action's nonce is not the account's next nonce, `expected`.
    error NonceMismatch(uint256 expected);
    /// @notice The action's deadline has passed.
    error ActionExpired();
    /// @notice The first action of an account is an UNLOOP.
    error UnloopWithoutLoop();
    /// @notice The action does not fit the account's `purpose`.
    error PurposeMismatch(Purpose purpose);
    /// @notice REDUCE needs an open debt position.
    error NotOpen();
    /// @notice LOOP and UNLOOP need this deployment's WETH debt and wstETH collateral.
    error NotStakedMarket();
    /// @notice A funded operation carries no margin.
    error ZeroMargin();
    /// @notice An unfunded operation carries margin.
    error UnexpectedMargin();
    /// @notice OPEN or LOOP borrows nothing.
    error ZeroFlashAmount();
    /// @notice OPEN or LOOP sets no debt limit.
    error ZeroDebtLimit();
    /// @notice Only CLOSE may retain its proceeds for a later shield.
    error PendingShieldNotAllowed();
    /// @notice LOOP requires a zero withdrawal amount.
    error UnusedWithdrawAmount();
    /// @notice Only a first OPEN or a LOOP can select an eMode category.
    error UnusedEModeCategory();
    /// @notice The account's debt, `debt`, exceeds the signed limit `limit`.
    error DebtLimitExceeded(uint256 debt, uint256 limit);
    /// @notice Debt `remaining` is left after an action that must repay it all.
    error DebtRemains(uint256 remaining);
    /// @notice REDUCE requires a positive amount below the outstanding debt.
    error ReduceAmountOutOfRange(uint256 flashAmount, uint256 outstanding);
    /// @notice UNLOOP repays `repay`, more than the debt `outstanding`.
    error RepayExceedsDebt(uint256 repay, uint256 outstanding);
    /// @notice There are no pending proceeds to withdraw.
    error NoPendingAssets();
    /// @notice The action moved a balance it must leave unchanged.
    error ProtectedBalanceChanged();
    /// @notice The closing fee `fee` exceeds the signed maximum `maximum`.
    error ProtocolFeeAboveMaximum(uint256 fee, uint256 maximum);
    /// @notice The closing fee `fee` exceeds the collateral released, `released`.
    error ProtocolFeeAboveReleased(uint256 fee, uint256 released);
    /// @notice The relayer fee `fee` exceeds a tenth of the collateral released, `maximum`.
    error RelayerFeeTooHigh(uint256 fee, uint256 maximum);
    /// @notice The protocol and relayer fees together exceed the collateral released.
    error FeesExceedReleased();
    /// @notice Aave charged a flash premium `premium` above the signed maximum `maximum`.
    error FlashFeeExceeded(uint256 premium, uint256 maximum);
    /// @notice A flash-loan callback arrived when none was expected or from someone other than Aave.
    error UnexpectedFlashCallback();
    /// @notice A flash-loan callback does not match the loan the action took.
    error FlashCallbackMismatch();
    /// @notice A flash loan returned without its callback running.
    error FlashCallbackMissing();
    /// @notice Staking minted `staked` wstETH, less than the signed minimum `minimum` or none.
    error StakeBelowMinimum(uint256 staked, uint256 minimum);
    /// @notice OPEN may spend `maxSwapInput` of borrowed debt, more than the debt limit `maxDebt`.
    error SwapBudgetExceedsDebt(uint256 maxSwapInput, uint256 maxDebt);
    /// @notice A swap asks for zero output or more than an `int256` holds.
    error InvalidSwapOutput(uint256 exactOutput);
    /// @notice The maximum swap input is zero.
    error ZeroSwapBudget();
    /// @notice A swap started while another is in progress.
    error SwapInProgress();
    /// @notice The factory has no pool for the market's tokens and fee tier.
    error NoSwapPool();
    /// @notice A swap callback arrived when none was expected or from another address than the active pool.
    error UnexpectedSwapCallback();
    /// @notice The swap callback's deltas do not pay the input and receive the output.
    error InvalidSwapDeltas();
    /// @notice The swap asks for `owed`, more than the remaining budget `budget`.
    error SwapBudgetExceeded(uint256 owed, uint256 budget);
    /// @notice The swap delivered `received` instead of `expected`.
    error InexactSwapOutput(uint256 received, uint256 expected);
    /// @notice An UNLOOP flash-swap callback does not match the swap the action started.
    error SwapCallbackMismatch();
    /// @notice An UNLOOP flash swap returned without its callback running.
    error SwapCallbackMissing();
    /// @notice Aave's post-action health factor is below the signed minimum.
    error UnsafeHealthFactor(uint256 healthFactor, uint256 minimum);
    /// @notice The collateral of the selected market must keep counting.
    error SelectedCollateral();

    /// @param aave The Aave V3 pool.
    /// @param factory The Uniswap V3 factory.
    /// @param weth Wrapped ether for staked loops, or zero together with `wstETH`.
    /// @param wstETH Lido's wstETH for staked loops, or zero together with `weth`.
    // forge-lint: disable-next-line(mixed-case-variable)
    constructor(IMarginAave aave, IUniswapV3Factory factory, IMarginWETH weth, IERC20 wstETH) {
        if ((address(weth) == address(0)) != (address(wstETH) == address(0))) revert InvalidStakingRoute();
        ADAPTER = msg.sender;
        AAVE = aave;
        FACTORY = factory;
        WETH = weth;
        WSTETH = wstETH;
        if (address(weth) != address(0)) STAKING = new MarginLidoStaking(weth, wstETH);
        // Only clones start in the uninitialized state.
        status = Status.CLOSED;
    }

    modifier onlyAdapter() {
        _checkAdapter();
        _;
    }

    modifier onlyActiveFlashLoan(address initiator) {
        _checkFlashLoan(initiator);
        _;
    }

    modifier onlyActiveSwapPool() {
        _checkSwapPool();
        _;
    }

    /// @notice Set the account's controller and first market. Called once, by the adapter, on a new clone.
    /// @param accountController The key that authorizes the account's actions.
    /// @param collateralAsset Collateral of the first market.
    /// @param debtAsset Debt asset of the first market.
    /// @param fee Uniswap V3 fee tier of the first market.
    function initialize(
        address accountController,
        IERC20 collateralAsset,
        IERC20 debtAsset,
        uint24 fee
    ) external onlyAdapter {
        if (status != Status.UNINITIALIZED) revert AlreadyInitialized();
        if (accountController == address(0)) revert ZeroController();
        if (address(collateralAsset) == address(debtAsset)) revert SameAsset();
        controller = accountController;
        collateral = collateralAsset;
        debt = debtAsset;
        poolFee = fee;
        status = Status.OPEN;
    }

    /// @notice Variable debt in the selected debt asset, in base units.
    function debtBalance() public view returns (uint256) {
        return debtBalanceOf(address(debt));
    }

    /// @notice Variable debt in the given Aave reserve, in base units.
    function debtBalanceOf(address asset) public view returns (uint256) {
        return IERC20(AAVE.getReserveData(asset).variableDebtTokenAddress).balanceOf(address(this));
    }

    /// @notice Aave's health factor for the account across all of its markets.
    /// @return value 1e18 is 1.0.
    function healthFactor() public view returns (uint256 value) {
        // Only the health factor is exposed by this getter.
        // forge-lint: disable-next-line
        (,,,,, value) = AAVE.getUserAccountData(address(this));
    }

    /// @notice Run one action the adapter has authorized.
    /// @dev Incoming margin was transferred by the adapter immediately before this call.
    /// @param feeBps The immutable adapter's current capped closing rate, in basis points.
    /// @return released Newly released collateral before protocol and relayer fees.
    /// @return protocolFee Fee on actual gross withdrawn collateral, bounded by the signed maximum.
    function execute(
        MarginTypes.Action calldata a,
        uint256 feeBps
    ) external onlyAdapter returns (uint256 released, uint256 protocolFee) {
        MarginTypes.Action calldata action = a;
        _beginExecution(action, feeBps);

        if (
            action.operation == MarginTypes.Operation.SHIELD
                || action.operation == MarginTypes.Operation.WITHDRAW_PENDING
        ) {
            released = _withdrawPending(action);
        } else {
            _validatePositionStatus(action.operation);
            Balances memory balances = _balances();
            (released, protocolFee) = _executePosition(action, balances, feeBps);
            _checkBalances(action, balances, released, protocolFee);
            _checkHealth(action);
            _updateStatus();
        }

        executing = false;
    }

    /// @notice Stop counting `asset` as collateral. Anyone can supply an Aave asset for this account, and
    /// while such an asset counts with LTV zero, Aave refuses withdrawals of other collateral that leave debt.
    /// @dev Aave refuses if the health factor would fall below 1.0, or if another counted collateral has
    /// LTV zero and `asset` does not. A later supply of `asset` by this account counts it again.
    function disableCollateral(address asset) external onlyAdapter {
        if (asset == address(collateral)) revert SelectedCollateral();
        AAVE.setUserUseReserveAsCollateral(asset, false);
    }

    // --- Callbacks ---

    /// @notice Stake LOOP margin and borrowed WETH, then supply the minted wstETH.
    /// @dev Aave opens variable debt after this callback. No premium or repayment is due here.
    function executeOperation(
        address[] calldata assets,
        uint256[] calldata amounts,
        uint256[] calldata premiums,
        address initiator,
        bytes calldata params
    ) external onlyActiveFlashLoan(initiator) returns (bool) {
        if (
            assets.length != 1 || amounts.length != 1 || premiums.length != 1 || premiums[0] != 0
                || activeFlash != keccak256(abi.encode(assets[0], amounts[0], params))
        ) revert FlashCallbackMismatch();
        activeFlash = bytes32(0);
        (MarginTypes.Action memory action,,) = abi.decode(params, (MarginTypes.Action, uint256, uint256));
        uint256 staked = _stake(action.margin + amounts[0]);
        if (staked == 0 || staked < action.minAssetsOut) revert StakeBelowMinimum(staked, action.minAssetsOut);
        _supply(staked);
        return true;
    }

    /// @notice Settle an OPEN, REDUCE or CLOSE flash loan and approve Aave's repayment.
    /// @dev The loan commitment binds both the signed action and protected balances.
    function executeOperation(
        address asset,
        uint256 amount,
        uint256 premium,
        address initiator,
        bytes calldata params
    ) external onlyActiveFlashLoan(initiator) returns (bool) {
        if (activeFlash != keccak256(abi.encode(asset, amount, params))) {
            revert FlashCallbackMismatch();
        }
        activeFlash = bytes32(0);
        (MarginTypes.Action memory action, Balances memory balances) =
            abi.decode(params, (MarginTypes.Action, Balances));
        if (premium > action.maxFlashFee) revert FlashFeeExceeded(premium, action.maxFlashFee);

        uint256 repayment = amount + premium;
        if (action.operation == MarginTypes.Operation.OPEN) {
            _openFlashPosition(action, balances, amount, repayment);
        } else {
            _unwindFlashPosition(action, balances, amount, repayment);
        }
        // Aave pulls repayment after the callback returns. _flash then clears the allowance.
        IERC20(asset).forceApprove(address(AAVE), repayment);
        return true;
    }

    /// @notice Pay the active Uniswap V3 pool within the signed input budget.
    /// @param data Empty for an ordinary swap. UNLOOP supplies the committed repayment terms.
    function uniswapV3SwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) external onlyActiveSwapPool {
        bool zeroForOne = address(swapInput) == IUniswapV3Pool(msg.sender).token0();
        (int256 owed, int256 received) = zeroForOne ? (amount0Delta, amount1Delta) : (amount1Delta, amount0Delta);
        if (owed <= 0 || received >= 0 || received == type(int256).min) revert InvalidSwapDeltas();
        // The guard above requires a positive input and a negatable output.
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 amountIn = uint256(owed);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 amountOut = uint256(-received);
        uint256 remaining = swapBudget;
        if (amountIn > remaining) revert SwapBudgetExceeded(amountIn, remaining);
        swapBudget = remaining - amountIn;
        if (data.length != 0 || swapContext != bytes32(0)) _unwind(data, amountOut);
        swapInput.safeTransfer(msg.sender, amountIn);
    }

    // --- Authorization ---

    function _checkAdapter() private view {
        if (msg.sender != ADAPTER) revert Unauthorized();
    }

    function _checkFlashLoan(address initiator) private view {
        if (!executing || msg.sender != address(AAVE) || initiator != address(this) || activeFlash == bytes32(0)) {
            revert UnexpectedFlashCallback();
        }
    }

    function _checkSwapPool() private view {
        if (!executing || msg.sender != swapPool || swapPool == address(0)) revert UnexpectedSwapCallback();
    }

    /// @dev Consume authorization before any external call. The guard remains set through settlement.
    function _beginExecution(MarginTypes.Action calldata action, uint256 feeBps) private {
        if (feeBps > MAX_FEE_BPS) revert FeeRateTooHigh(feeBps);
        if (executing) revert AlreadyExecuting();
        if (action.account != address(this)) revert WrongAccount();
        if (action.controller != controller) revert WrongController();
        if (action.nonce != nonce) revert NonceMismatch(nonce);
        if (action.collateral == action.debt) revert SameAsset();
        // Use the same signed deadline as the adapter.
        // forge-lint: disable-next-line
        if (block.timestamp > action.deadline) revert ActionExpired();
        // eMode is account-wide. An ordinary OPEN can select it only on
        // the very first action, before the account has any other markets.
        if (
            action.eModeCategory != 0 && action.operation != MarginTypes.Operation.LOOP
                && !(action.operation == MarginTypes.Operation.OPEN && purpose == Purpose.UNSET && nonce == 0)
        ) revert UnusedEModeCategory();

        Purpose selected = _checkedPurpose(action);
        executing = true;
        withdrawnCollateral = 0;
        if (purpose == Purpose.UNSET) purpose = selected;
        ++nonce;
        collateral = IERC20(action.collateral);
        debt = IERC20(action.debt);
        poolFee = action.poolFee;
        pendingAssets = pendingAssetsOf[action.collateral];
    }

    // --- Position operations ---

    /// @dev Only REDUCE requires an open position. Closed accounts may hold residual collateral.
    function _validatePositionStatus(MarginTypes.Operation operation) private view {
        if (status == Status.UNINITIALIZED) revert NotInitialized();
        if (operation == MarginTypes.Operation.REDUCE && status != Status.OPEN) revert NotOpen();
    }

    function _balances() private view returns (Balances memory balances) {
        balances.debt = debt.balanceOf(address(this));
        balances.collateral = collateral.balanceOf(address(this));
    }

    /// @dev Funded handlers adjust the memory snapshot to exclude incoming margin. Every position
    /// operation returns to the same balance and health checks in execute.
    function _executePosition(
        MarginTypes.Action calldata action,
        Balances memory balances,
        uint256 feeBps
    ) private returns (uint256 released, uint256 protocolFee) {
        if (action.operation == MarginTypes.Operation.OPEN) {
            _executeOpen(action, balances);
            return (0, 0);
        }
        if (action.operation == MarginTypes.Operation.LOOP) {
            balances.debt -= action.margin;
            _executeStakedLoop(action, balances, debtBalance());
            return (0, 0);
        }
        if (action.operation == MarginTypes.Operation.ADD_COLLATERAL) {
            _executeAddCollateral(action, balances);
            return (0, 0);
        }
        if (action.operation == MarginTypes.Operation.REPAY) {
            _executeRepay(action, balances);
            return (0, 0);
        }
        if (action.operation == MarginTypes.Operation.UNLOOP) {
            _executeStakedLoop(action, balances, debtBalance());
        } else if (action.operation == MarginTypes.Operation.CLOSE) {
            _executeClose(action, balances);
        } else {
            // SHIELD and WITHDRAW_PENDING bypass position execution. Only REDUCE remains.
            _executeReduce(action, balances);
        }

        released = collateral.balanceOf(address(this)) - balances.collateral;
        protocolFee = _release(action, released, feeBps);
    }

    function _executeOpen(MarginTypes.Action calldata action, Balances memory balances) private {
        if (action.margin == 0) revert ZeroMargin();
        if (action.flashAmount == 0) revert ZeroFlashAmount();
        if (action.maxDebt == 0) revert ZeroDebtLimit();
        if (action.pendingShield) revert PendingShieldNotAllowed();
        _selectMode(action.eModeCategory);
        uint256 startingDebt = debtBalance();
        balances.collateral -= action.margin;
        _flash(action, address(collateral), action.flashAmount, balances);
        _checkDebtLimit(debtBalance(), startingDebt + action.maxDebt);
    }

    function _executeAddCollateral(MarginTypes.Action calldata action, Balances memory balances) private {
        if (action.margin == 0) revert ZeroMargin();
        if (action.pendingShield) revert PendingShieldNotAllowed();
        balances.collateral -= action.margin;
        _supply(action.margin);
    }

    function _executeRepay(MarginTypes.Action calldata action, Balances memory balances) private {
        if (action.margin == 0) revert ZeroMargin();
        if (action.pendingShield) revert PendingShieldNotAllowed();
        balances.debt -= action.margin;
        uint256 paid = _repayDebt(action.margin, action.margin);
        // Return any overpayment through the adapter's refund path.
        if (action.margin > paid) debt.safeTransfer(ADAPTER, action.margin - paid);
    }

    /// @dev Closing an already repaid debt asset still withdraws its selected residual collateral.
    function _executeClose(MarginTypes.Action calldata action, Balances memory balances) private {
        if (action.margin != 0) revert UnexpectedMargin();
        uint256 outstanding = debtBalance();
        _checkDebtLimit(outstanding, action.maxDebt);

        if (outstanding == 0) {
            _withdrawResidualCollateral(action.withdrawAmount);
        } else {
            _flash(action, address(debt), outstanding + CLOSE_DEBT_BUFFER, balances);
        }
        uint256 remaining = debtBalance();
        if (remaining != 0) revert DebtRemains(remaining);
    }

    function _executeReduce(MarginTypes.Action calldata action, Balances memory balances) private {
        if (action.margin != 0) revert UnexpectedMargin();
        if (action.pendingShield) revert PendingShieldNotAllowed();
        uint256 outstanding = debtBalance();
        _checkDebtLimit(outstanding, action.maxDebt);
        if (action.flashAmount == 0 || action.flashAmount >= outstanding) {
            revert ReduceAmountOutOfRange(action.flashAmount, outstanding);
        }
        _flash(action, address(debt), action.flashAmount, balances);
    }

    function _withdrawResidualCollateral(uint256 requested) private {
        IERC20 aToken = IERC20(AAVE.getReserveData(address(collateral)).aTokenAddress);
        // Skip the withdrawal only when there are no reserve shares left.
        // forge-lint: disable-next-line
        if (aToken.balanceOf(address(this)) == 0) return;
        // The executing flag stays set through withdrawal and pending balance accounting.
        // forge-lint: disable-next-line
        withdrawnCollateral = AAVE.withdraw(address(collateral), _closeWithdrawal(requested), address(this));
    }

    // --- Proceeds and balances ---

    /// @dev CLOSE already charged the fee. Clear the ledger before transferring the pending balance.
    function _withdrawPending(MarginTypes.Action calldata action) private returns (uint256 released) {
        if (pendingAssets == 0) revert NoPendingAssets();
        if (action.margin != 0) revert UnexpectedMargin();
        if (action.pendingShield) revert PendingShieldNotAllowed();
        released = pendingAssets;
        pendingAssets = 0;
        delete pendingAssetsOf[action.collateral];
        --pendingAssetCount;
        // Releasing loose collateral leaves loans unchanged and must remain possible if Aave is unavailable.
        if (status != Status.OPEN) status = pendingAssetCount == 0 ? Status.CLOSED : Status.PENDING_SHIELD;
        collateral.safeTransfer(ADAPTER, released);
    }

    /// @dev Only newly retained pending proceeds may increase the protected collateral balance.
    function _checkBalances(
        MarginTypes.Action calldata action,
        Balances memory balances,
        uint256 released,
        uint256 protocolFee
    ) private view {
        uint256 retained = action.pendingShield ? released - action.relayerFee - protocolFee : 0;
        // forge-lint: disable-next-item
        if (
            debt.balanceOf(address(this)) != balances.debt
                || collateral.balanceOf(address(this)) != balances.collateral + retained
        ) revert ProtectedBalanceChanged();
    }

    /// @dev Charge only gross Aave withdrawals. A deferred exit retains the net amount on the account.
    function _release(
        MarginTypes.Action calldata action,
        uint256 released,
        uint256 feeBps
    ) private returns (uint256 protocolFee) {
        protocolFee = MarginTypes.closingFee(withdrawnCollateral, feeBps);
        if (protocolFee > action.maxProtocolFee) revert ProtocolFeeAboveMaximum(protocolFee, action.maxProtocolFee);
        if (protocolFee > released) revert ProtocolFeeAboveReleased(protocolFee, released);
        if (!action.pendingShield) {
            collateral.safeTransfer(ADAPTER, released);
            return protocolFee;
        }

        uint256 maxRelayerFee = released / MarginConstants.RELAYER_FEE_DIVISOR;
        if (action.relayerFee > maxRelayerFee) revert RelayerFeeTooHigh(action.relayerFee, maxRelayerFee);
        if (protocolFee + action.relayerFee > released) revert FeesExceedReleased();
        uint256 retained = released - action.relayerFee - protocolFee;
        if (pendingAssetsOf[action.collateral] == 0 && retained != 0) ++pendingAssetCount;
        pendingAssetsOf[action.collateral] += retained;
        pendingAssets = pendingAssetsOf[action.collateral];
        collateral.safeTransfer(ADAPTER, action.relayerFee + protocolFee);
    }

    // --- Account constraints ---

    /// @dev Purpose survives closure so staked loop collateral can never back a trading position.
    function _checkedPurpose(MarginTypes.Action calldata action) private view returns (Purpose selected) {
        selected = purpose;
        if (selected == Purpose.UNSET) {
            if (action.operation == MarginTypes.Operation.UNLOOP) revert UnloopWithoutLoop();
            selected = action.operation == MarginTypes.Operation.LOOP ? Purpose.STAKED_LOOP : Purpose.TRADING;
        }
        if (selected == Purpose.STAKED_LOOP) {
            if (
                action.operation == MarginTypes.Operation.OPEN || action.collateral != address(WSTETH)
                    || action.debt != address(WETH)
            ) {
                revert PurposeMismatch(selected);
            }
        } else if (action.operation == MarginTypes.Operation.LOOP || action.operation == MarginTypes.Operation.UNLOOP) {
            revert PurposeMismatch(selected);
        }
    }

    /// @dev Aave interprets uint256.max as the entire reserve balance. A partial withdrawal
    /// leaves the remaining collateral available to back other markets.
    function _closeWithdrawal(uint256 requested) private pure returns (uint256) {
        return requested == 0 ? type(uint256).max : requested;
    }

    function _checkDebtLimit(uint256 current, uint256 limit) private pure {
        if (current > limit) revert DebtLimitExceeded(current, limit);
    }

    /// @dev A signed health floor limits risk at inclusion. Adding collateral and repaying
    /// debt remain available regardless of current health.
    function _checkHealth(MarginTypes.Action calldata action) private view {
        if (
            action.minHealthFactor == 0
                || (!MarginTypes.opens(action.operation)
                    && action.operation != MarginTypes.Operation.REDUCE
                    && action.operation != MarginTypes.Operation.CLOSE
                    && action.operation != MarginTypes.Operation.UNLOOP)
        ) return;
        uint256 current = healthFactor();
        if (current < action.minHealthFactor) revert UnsafeHealthFactor(current, action.minHealthFactor);
    }

    /// @dev Status summarizes debt and pending proceeds across all markets. CLOSED can still
    /// hold supplied collateral, which remains withdrawable through a debt-free CLOSE.
    function _updateStatus() private {
        // Only outstanding debt determines whether any market remains open. Aave's borrowing flags need
        // no price, unlike getUserAccountData, which prices every counted collateral.
        if (AAVE.getUserConfiguration(address(this)) & BORROWING_MASK != 0) {
            status = Status.OPEN;
            return;
        }
        status = pendingAssetCount != 0 ? Status.PENDING_SHIELD : Status.CLOSED;
    }

    // --- Loans and staking ---

    function _flash(
        MarginTypes.Action calldata action,
        address asset,
        uint256 amount,
        Balances memory balances
    ) private {
        bytes memory params = abi.encode(action, balances);
        activeFlash = keccak256(abi.encode(asset, amount, params));
        // Only the committed Aave callback may run during execution. It must consume activeFlash.
        // forge-lint: disable-next-line
        AAVE.flashLoanSimple(address(this), asset, amount, params, 0);
        if (activeFlash != bytes32(0)) revert FlashCallbackMissing();
        IERC20(asset).forceApprove(address(AAVE), 0);
    }

    /// @dev Both operations require the configured WETH debt and wstETH collateral.
    /// The snapshot already excludes any WETH margin supplied for LOOP.
    function _executeStakedLoop(
        MarginTypes.Action calldata action,
        Balances memory balances,
        uint256 startingDebt
    ) private {
        bool stakedMarket = address(WETH) != address(0) && action.debt == address(WETH)
            && action.collateral == address(WSTETH);
        if (!stakedMarket) revert NotStakedMarket();
        if (action.pendingShield) revert PendingShieldNotAllowed();
        if (action.operation == MarginTypes.Operation.UNLOOP) _unloop(action);
        else _openLoop(action, balances, startingDebt);
    }

    /// @dev The execution lock spans the mode change and the subsequent borrowing.
    function _selectMode(uint8 category) private {
        if (category != 0 && AAVE.getUserEMode(address(this)) != category) {
            // forge-lint: disable-next-line
            AAVE.setUserEMode(category);
        }
    }

    /// @dev Enter the signed E-mode before borrowing and staking the WETH.
    function _openLoop(MarginTypes.Action calldata action, Balances memory balances, uint256 startingDebt) private {
        if (action.margin == 0) revert ZeroMargin();
        if (action.flashAmount == 0) revert ZeroFlashAmount();
        if (action.maxDebt == 0) revert ZeroDebtLimit();
        if (action.withdrawAmount != 0) revert UnusedWithdrawAmount();
        _selectMode(action.eModeCategory);
        _borrowForLoop(action, balances);
        _checkDebtLimit(debtBalance(), startingDebt + action.maxDebt);
    }

    /// @dev A flash swap buys the WETH debt with wstETH. Release the unused collateral.
    function _unloop(MarginTypes.Action calldata action) private {
        if (action.margin != 0) revert UnexpectedMargin();
        uint256 outstanding = debtBalance();
        _checkDebtLimit(outstanding, action.maxDebt);
        bool repayAll = action.flashAmount == 0;
        uint256 repayment = repayAll ? outstanding : action.flashAmount;
        if (repayment > outstanding) revert RepayExceedsDebt(repayment, outstanding);
        if (repayment != 0) {
            _swap(
                collateral,
                debt,
                repayment,
                action.maxSwapInput,
                action.sqrtPriceLimitX96,
                abi.encode(repayment, action.withdrawAmount, repayAll)
            );
            if (repayAll) {
                uint256 remaining = debtBalance();
                if (remaining != 0) revert DebtRemains(remaining);
            }
        } else {
            // A third party may have repaid the debt, leaving supplied collateral.
            _withdrawResidualCollateral(action.withdrawAmount);
        }
    }

    /// @dev Aave transfers WETH before the callback and opens variable debt afterwards.
    function _borrowForLoop(MarginTypes.Action calldata action, Balances memory balances) private {
        bytes memory params = abi.encode(action, balances.collateral, balances.debt);
        address[] memory assets = new address[](1);
        uint256[] memory amounts = new uint256[](1);
        uint256[] memory modes = new uint256[](1);
        assets[0] = address(WETH);
        amounts[0] = action.flashAmount;
        modes[0] = VARIABLE_RATE_MODE;
        activeFlash = keccak256(abi.encode(address(WETH), action.flashAmount, params));
        // The execution lock remains set through the authenticated Aave callback.
        // forge-lint: disable-next-line
        AAVE.flashLoan(address(this), assets, amounts, modes, address(this), params, 0);
        if (activeFlash != bytes32(0)) revert FlashCallbackMissing();
    }

    /// @dev Paused Lido staking or an exhausted stake limit reverts the whole action.
    function _stake(uint256 amount) private returns (uint256 minted) {
        uint256 balanceBefore = WSTETH.balanceOf(address(this));
        IERC20(address(WETH)).forceApprove(address(STAKING), amount);
        // Use the measured wstETH increase below to determine minted shares.
        // forge-lint: disable-next-line
        STAKING.stake(amount);
        IERC20(address(WETH)).forceApprove(address(STAKING), 0);
        minted = WSTETH.balanceOf(address(this)) - balanceBefore;
    }

    /// @dev Supply funded plus borrowed collateral, borrow the signed debt ceiling, buy the exact
    /// flash repayment, then repay unused borrowing without touching the account's existing tokens.
    function _openFlashPosition(
        MarginTypes.Action memory action,
        Balances memory balances,
        uint256 amount,
        uint256 repayment
    ) private {
        _supply(action.margin + amount);
        AAVE.borrow(address(debt), action.maxDebt, VARIABLE_RATE_MODE, 0, address(this));
        if (action.maxSwapInput > action.maxDebt) revert SwapBudgetExceedsDebt(action.maxSwapInput, action.maxDebt);
        _swap(debt, collateral, repayment, action.maxSwapInput, action.sqrtPriceLimitX96, "");
        uint256 unusedDebt = debt.balanceOf(address(this)) - balances.debt;
        if (unusedDebt != 0) _repayDebt(unusedDebt, unusedDebt);
    }

    /// @dev Spend only collateral withdrawn by this action. Unused flash principal contributes to
    /// repayment before any swap, including the rounding buffer on a full close.
    function _unwindFlashPosition(
        MarginTypes.Action memory action,
        Balances memory balances,
        uint256 amount,
        uint256 repayment
    ) private {
        bool closing = action.operation == MarginTypes.Operation.CLOSE;
        _repayDebt(closing ? type(uint256).max : amount, amount);
        uint256 withdrawal = closing ? _closeWithdrawal(action.withdrawAmount) : action.withdrawAmount;
        withdrawnCollateral = AAVE.withdraw(address(collateral), withdrawal, address(this));

        uint256 availableCollateral = collateral.balanceOf(address(this)) - balances.collateral;
        uint256 swapLimit = action.maxSwapInput < availableCollateral ? action.maxSwapInput : availableCollateral;
        uint256 unusedDebt = debt.balanceOf(address(this)) - balances.debt;
        if (unusedDebt < repayment) {
            _swap(collateral, debt, repayment - unusedDebt, swapLimit, action.sqrtPriceLimitX96, "");
        }
    }

    /// @dev A full close requests max repayment but approves only its flash principal. Always clear
    /// the allowance before another external interaction, even when Aave consumes less than approved.
    function _repayDebt(uint256 requested, uint256 allowance) private returns (uint256 paid) {
        debt.forceApprove(address(AAVE), allowance);
        paid = AAVE.repay(address(debt), requested, VARIABLE_RATE_MODE, address(this));
        debt.forceApprove(address(AAVE), 0);
    }

    /// @dev Aave counts a supply as collateral by itself only when the account held none of the asset,
    /// and anyone can transfer aTokens to the account first. Aave returns early if it already counts.
    function _supply(uint256 amount) private {
        collateral.forceApprove(address(AAVE), amount);
        AAVE.supply(address(collateral), amount, address(this), 0);
        collateral.forceApprove(address(AAVE), 0);
        AAVE.setUserUseReserveAsCollateral(address(collateral), true);
    }

    // --- Swaps ---

    /// @dev An UNLOOP callback uses the output immediately for Aave repayment. Only an
    /// ordinary swap must increase the output balance by the exact requested amount.
    function _swap(
        IERC20 input,
        IERC20 output,
        uint256 exactOutput,
        uint256 maximum,
        uint160 limit,
        bytes memory data
    ) private {
        // The positive signed maximum fits in an unsigned word of the same width.
        // forge-lint: disable-next-line(unsafe-typecast)
        if (exactOutput == 0 || exactOutput > uint256(type(int256).max)) {
            revert InvalidSwapOutput(exactOutput);
        }
        if (maximum == 0) revert ZeroSwapBudget();
        if (swapPool != address(0)) revert SwapInProgress();
        address target = FACTORY.getPool(address(input), address(output), poolFee);
        if (target.code.length == 0) revert NoSwapPool();
        bool zeroForOne = address(input) < address(output);
        if (limit == 0) {
            limit = zeroForOne ? MIN_SQRT_PRICE_LIMIT : MAX_SQRT_PRICE_LIMIT;
        }
        swapPool = target;
        swapInput = input;
        swapBudget = maximum;
        if (data.length != 0) swapContext = keccak256(data);
        uint256 outputBefore = output.balanceOf(address(this));
        // The signed output is bounded above. The active pool must remain set for its callback.
        // The callback or the measured balance delta below establishes the amount received.
        // forge-lint: disable-next-line
        IUniswapV3Pool(target).swap(address(this), zeroForOne, -int256(exactOutput), limit, data);
        swapPool = address(0);
        swapBudget = 0;
        if (data.length != 0) {
            if (swapContext != bytes32(0)) revert SwapCallbackMissing();
        } else {
            uint256 received = output.balanceOf(address(this)) - outputBefore;
            if (received != exactOutput) revert InexactSwapOutput(received, exactOutput);
        }
    }

    /// @dev Consume the swap commitment before repaying Aave. The released wstETH pays the pool.
    function _unwind(bytes calldata data, uint256 received) private {
        if (keccak256(data) != swapContext) revert SwapCallbackMismatch();
        swapContext = bytes32(0);
        (uint256 repayment, uint256 withdrawAmount, bool repayAll) = abi.decode(data, (uint256, uint256, bool));
        if (received != repayment) revert InexactSwapOutput(received, repayment);
        _repayDebt(repayAll ? type(uint256).max : repayment, repayment);
        withdrawnCollateral = AAVE.withdraw(address(collateral), _closeWithdrawal(withdrawAmount), address(this));
    }
}
