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

/// @notice Persistent, non-upgradeable collateral/debt isolation for ONE user-controlled account.
/// Only the immutable adapter can invoke typed actions. It verifies controller signatures.
/// No delegation, arbitrary calls, admin sweep or access to SEAL backing exists here.
/// @dev LOOP stakes WETH into Lido's wstETH through STAKING, which this implementation deploys.
/// Chains without Lido staking deploy with zero WETH and WSTETH, which disables LOOP.
///
/// State that only means something inside one `execute` (the nesting flag, the expected flash-loan and
/// flash-swap callbacks, the swap budget and the collateral withdrawn) lives in transient storage. Every
/// `execute` sets each value before it is read and clears the callback expectations once they are used,
/// so a batch running several actions on one account in one transaction sees no stale value, and nothing
/// survives the transaction.
///
/// Every allowance the account grants Aave, Lido staking or a swap pool is reset to zero after the call
/// that uses it.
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
    /// subtract only the margin just received from the adapter; donations and pending assets stay.
    struct Balances {
        uint256 collateral;
        uint256 debt;
    }

    uint256 private constant MAX_FEE_BPS = MarginConstants.MAX_PROTOCOL_FEE_BPS;
    uint256 private constant FEE_DENOMINATOR = MarginConstants.FEE_DENOMINATOR;
    uint256 private constant VARIABLE_RATE_MODE = 2;
    /// @dev Buffer for variable-debt rounding between the balance read and Aave repayment.
    uint256 private constant CLOSE_DEBT_BUFFER = 2;
    /// @dev Uniswap V3's exclusive TickMath bounds, shifted inward by one unit for swaps.
    uint160 private constant MIN_SQRT_PRICE_LIMIT = 4_295_128_740;
    uint160 private constant MAX_SQRT_PRICE_LIMIT = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341;

    /// @notice The adapter that deployed this implementation, the only caller of `initialize` and `execute`.
    address public immutable ADAPTER;
    /// @notice The Aave V3 pool the account lends and borrows on.
    IMarginAave public immutable AAVE;
    /// @notice The Uniswap V3 factory whose pools the account swaps through.
    IUniswapV3Factory public immutable FACTORY;
    /// @notice Wrapped ether, the debt asset of a staked loop; zero where Lido is absent.
    IMarginWETH public immutable WETH;
    /// @notice Lido's wstETH, the collateral of a staked loop; zero where Lido is absent.
    IERC20 public immutable WSTETH;
    /// @notice The stateless WETH to wstETH staking route; zero where Lido is absent.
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
    /// @notice Pending proceeds of the latest selected collateral; use `pendingAssetsOf` for portfolios.
    uint256 public pendingAssets;
    /// @notice Proceeds retained here for a later SHIELD or WITHDRAW_PENDING, per collateral token.
    mapping(address => uint256) public pendingAssetsOf;
    /// @notice How many collateral tokens have pending proceeds.
    uint256 public pendingAssetCount;
    /// @notice Whether the account trades or runs a staked loop, fixed by its first action.
    Purpose public purpose;

    bool private transient executing;
    /// @dev Hash of the one flash-loan callback the current action expects; zero when none.
    bytes32 private transient activeFlash;
    /// @dev The pool of the swap in progress; zero when none.
    address private transient swapPool;
    /// @dev The token the swap in progress pays.
    IERC20 private transient swapInput;
    /// @dev What the swap in progress may still pay.
    uint256 private transient swapBudget;
    /// @dev Hash of the one UNLOOP flash-swap callback the current swap expects; zero when none.
    bytes32 private transient swapContext;
    /// @dev Collateral Aave paid out during the current action, the base of the closing fee.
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
    /// @notice LOOP carries a `withdrawAmount`; its E-mode category is `eModeCategory`.
    error UnusedWithdrawAmount();
    /// @notice An operation other than LOOP carries an E-mode category.
    error UnusedEModeCategory();
    /// @notice The account's debt, `debt`, exceeds the signed limit `limit`.
    error DebtLimitExceeded(uint256 debt, uint256 limit);
    /// @notice Debt `remaining` is left after an action that must repay it all.
    error DebtRemains(uint256 remaining);
    /// @notice REDUCE must repay part of the debt `outstanding`, not none or all of it.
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
    /// @notice A swap may pay nothing.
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

    /// @param aave The Aave V3 pool.
    /// @param factory The Uniswap V3 factory.
    /// @param weth Wrapped ether for staked loops, or zero together with `wstETH`.
    /// @param wstETH Lido's wstETH for staked loops, or zero together with `weth`.
    constructor(IMarginAave aave, IUniswapV3Factory factory, IMarginWETH weth, IERC20 wstETH) {
        if ((address(weth) == address(0)) != (address(wstETH) == address(0))) revert InvalidStakingRoute();
        ADAPTER = msg.sender;
        AAVE = aave;
        FACTORY = factory;
        WETH = weth;
        WSTETH = wstETH;
        if (address(weth) != address(0)) STAKING = new MarginLidoStaking(weth, wstETH);
        status = Status.CLOSED; // implementation itself is never an account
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

    /// @notice The account's variable debt in the selected debt asset.
    /// @return The debt, in debt-asset units.
    function debtBalance() public view returns (uint256) {
        return debtBalanceOf(address(debt));
    }

    /// @notice The account's variable debt in `asset`.
    /// @param asset An Aave reserve.
    /// @return The debt, in `asset` units.
    function debtBalanceOf(address asset) public view returns (uint256) {
        return IERC20(AAVE.getReserveData(asset).variableDebtTokenAddress).balanceOf(address(this));
    }

    /// @notice Aave's health factor for the account across all of its markets.
    /// @return value 1e18 is 1.0.
    function healthFactor() public view returns (uint256 value) {
        (,,,,, value) = AAVE.getUserAccountData(address(this));
    }

    /// @notice Run one action the adapter has authorized.
    /// @dev Incoming margin was transferred by the adapter immediately before this call.
    /// @param a The action.
    /// @param feeBps The immutable adapter's current capped closing rate, in basis points.
    /// @return released Newly released collateral before protocol and relayer fees.
    /// @return protocolFee Fee on actual gross withdrawn collateral, bounded by the signed maximum.
    function execute(
        MarginTypes.Action calldata a,
        uint256 feeBps
    ) external onlyAdapter returns (uint256 released, uint256 protocolFee) {
        _beginExecution(a, feeBps);

        if (a.operation == MarginTypes.Operation.SHIELD || a.operation == MarginTypes.Operation.WITHDRAW_PENDING) {
            released = _withdrawPending(a);
        } else {
            _validatePositionStatus(a.operation);
            Balances memory balances = _balances();
            (released, protocolFee) = _executePosition(a, balances, feeBps);
            _checkBalances(a, balances, released, protocolFee);
            _checkHealth(a);
            _updateStatus();
        }

        executing = false;
    }

    /// @notice Multi-asset flash callback, used only by LOOP's debt-mode loan. Nothing is repaid here.
    /// @param assets The borrowed assets: WETH alone.
    /// @param amounts The borrowed amounts: the action's `flashAmount`.
    /// @param premiums Aave's premiums: zero in debt mode.
    /// @param initiator The loan's initiator: this account.
    /// @param params The action and protected balances the loan was taken with.
    /// @return True, as Aave requires.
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
        activeFlash = bytes32(0); // exactly one callback, before invoking external code
        (MarginTypes.Action memory a,,) = abi.decode(params, (MarginTypes.Action, uint256, uint256));
        uint256 staked = _stake(a.margin + amounts[0]);
        if (staked == 0 || staked < a.minAssetsOut) revert StakeBelowMinimum(staked, a.minAssetsOut);
        _supply(staked);
        return true;
    }

    /// @notice Single-asset flash callback of OPEN, REDUCE and CLOSE. Approves the repayment Aave pulls.
    /// @param asset The borrowed asset.
    /// @param amount The borrowed amount.
    /// @param premium Aave's premium, at most the action's `maxFlashFee`.
    /// @param initiator The loan's initiator: this account.
    /// @param params The action and protected balances the loan was taken with.
    /// @return True, as Aave requires.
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
        activeFlash = bytes32(0); // exactly one callback, before invoking external code
        (MarginTypes.Action memory action, Balances memory balances) =
            abi.decode(params, (MarginTypes.Action, Balances));
        if (premium > action.maxFlashFee) revert FlashFeeExceeded(premium, action.maxFlashFee);

        uint256 repayment = amount + premium;
        if (action.operation == MarginTypes.Operation.OPEN) {
            _openFlashPosition(action, balances, amount, repayment);
        } else {
            _unwindFlashPosition(action, balances, amount, repayment);
        }
        // Aave pulls exactly this after the callback returns; `_flash` resets the allowance afterwards.
        IERC20(asset).forceApprove(address(AAVE), repayment);
        return true;
    }

    /// @notice Uniswap V3 swap callback: pays the active pool what the swap owes, within the signed budget.
    /// @param amount0Delta The pool's token0 balance change.
    /// @param amount1Delta The pool's token1 balance change.
    /// @param data Empty for an exact-output swap; the UNLOOP repayment terms for a flash swap.
    function uniswapV3SwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) external onlyActiveSwapPool {
        bool zeroForOne = address(swapInput) == IUniswapV3Pool(msg.sender).token0();
        int256 owed = zeroForOne ? amount0Delta : amount1Delta;
        int256 received = zeroForOne ? amount1Delta : amount0Delta;
        if (owed <= 0 || received >= 0 || received == type(int256).min) revert InvalidSwapDeltas();
        // The guard above requires a positive input and a negatable output.
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 amountIn = uint256(owed);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 amountOut = uint256(-received);
        if (amountIn > swapBudget) revert SwapBudgetExceeded(amountIn, swapBudget);
        swapBudget -= amountIn;
        if (data.length != 0 || swapContext != bytes32(0)) _unwind(data, amountOut);
        swapInput.safeTransfer(msg.sender, amountIn);
    }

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
        withdrawnCollateral = 0;
        if (executing) revert AlreadyExecuting();
        if (action.account != address(this)) revert WrongAccount();
        if (action.controller != controller) revert WrongController();
        if (action.nonce != nonce) revert NonceMismatch(nonce);
        if (action.collateral == action.debt) revert SameAsset();
        if (block.timestamp > action.deadline) revert ActionExpired();
        if (action.eModeCategory != 0 && action.operation != MarginTypes.Operation.LOOP) revert UnusedEModeCategory();

        _checkPurpose(action);
        executing = true;
        ++nonce;
        collateral = IERC20(action.collateral);
        debt = IERC20(action.debt);
        poolFee = action.poolFee;
        pendingAssets = pendingAssetsOf[action.collateral];
    }

    /// @dev CLOSED and PENDING_SHIELD accounts may reopen, receive rescue funding or close residual
    /// collateral. Only REDUCE requires OPEN; pending withdrawals have their own balance validation.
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
            _stakedLoop(action, balances.collateral, balances.debt, debtBalance());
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
            _stakedLoop(action, balances.collateral, balances.debt, debtBalance());
        } else if (action.operation == MarginTypes.Operation.CLOSE) {
            _executeClose(action, balances);
        } else {
            // Every other operation has returned or branched above; only REDUCE is left.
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
        // Overpayment remains user-owned; return it through the adapter's refund funding.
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
        if (aToken.balanceOf(address(this)) == 0) return;
        withdrawnCollateral = AAVE.withdraw(address(collateral), _closeWithdrawal(requested), address(this));
    }

    /// @dev Pending proceeds were charged at CLOSE. Clear the ledger before transferring them;
    /// this path neither changes the lending position nor charges another closing fee.
    function _withdrawPending(MarginTypes.Action calldata action) private returns (uint256 released) {
        if (pendingAssets == 0) revert NoPendingAssets();
        if (action.margin != 0) revert UnexpectedMargin();
        if (action.pendingShield) revert PendingShieldNotAllowed();
        released = pendingAssets;
        pendingAssets = 0;
        delete pendingAssetsOf[action.collateral];
        --pendingAssetCount;
        // Releasing loose collateral changes no loan. Keep an open position's last recorded
        // status so an unavailable Aave account-data getter cannot block release.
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
        if (
            debt.balanceOf(address(this)) != balances.debt
                || collateral.balanceOf(address(this)) != balances.collateral + retained
        ) revert ProtectedBalanceChanged();
    }

    /// @dev Charge only actual Aave withdrawals; store pending proceeds after this one charge.
    function _release(
        MarginTypes.Action calldata a,
        uint256 released,
        uint256 feeBps
    ) private returns (uint256 protocolFee) {
        protocolFee = withdrawnCollateral / FEE_DENOMINATOR * feeBps + withdrawnCollateral % FEE_DENOMINATOR * feeBps
            / FEE_DENOMINATOR;
        if (protocolFee > a.maxProtocolFee) revert ProtocolFeeAboveMaximum(protocolFee, a.maxProtocolFee);
        if (protocolFee > released) revert ProtocolFeeAboveReleased(protocolFee, released);
        if (!a.pendingShield) {
            collateral.safeTransfer(ADAPTER, released);
            return protocolFee;
        }

        uint256 maxRelayerFee = released / MarginConstants.RELAYER_FEE_DIVISOR;
        if (a.relayerFee > maxRelayerFee) revert RelayerFeeTooHigh(a.relayerFee, maxRelayerFee);
        if (protocolFee + a.relayerFee > released) revert FeesExceedReleased();
        uint256 retained = released - a.relayerFee - protocolFee;
        if (pendingAssetsOf[a.collateral] == 0 && retained != 0) ++pendingAssetCount;
        pendingAssetsOf[a.collateral] += retained;
        pendingAssets = pendingAssetsOf[a.collateral];
        collateral.safeTransfer(ADAPTER, a.relayerFee + protocolFee);
    }

    /// @dev Loop collateral must never back trading orders. The adapters share an implementation,
    /// but a controller must use a distinct salt/account for each purpose (and funding adapter).
    /// Keep the purpose on close so reopening cannot turn a loop account into a trading account.
    function _checkPurpose(MarginTypes.Action calldata a) private {
        if (purpose == Purpose.UNSET) {
            if (a.operation == MarginTypes.Operation.UNLOOP) revert UnloopWithoutLoop();
            purpose = a.operation == MarginTypes.Operation.LOOP ? Purpose.STAKED_LOOP : Purpose.TRADING;
        }
        if (purpose == Purpose.STAKED_LOOP) {
            if (a.operation == MarginTypes.Operation.OPEN || a.collateral != address(WSTETH) || a.debt != address(WETH))
            {
                revert PurposeMismatch(purpose);
            }
        } else if (a.operation == MarginTypes.Operation.LOOP || a.operation == MarginTypes.Operation.UNLOOP) {
            revert PurposeMismatch(purpose);
        }
    }

    /// @dev CLOSE repays the whole selected debt asset. A zero `withdrawAmount` withdraws all of the
    /// selected collateral; a nonzero amount withdraws only that much, so one short in a cross-margin
    /// account can close while the shared collateral keeps backing the account's other markets.
    function _closeWithdrawal(uint256 requested) private pure returns (uint256) {
        return requested == 0 ? type(uint256).max : requested;
    }

    function _checkDebtLimit(uint256 current, uint256 limit) private pure {
        if (current > limit) revert DebtLimitExceeded(current, limit);
    }

    /// @dev A signed floor bounds delayed inclusion, oracle drift and sandwiching for risk-taking
    /// operations. Adding collateral and repaying debt always improve health and stay available.
    function _checkHealth(MarginTypes.Action calldata a) private view {
        if (
            a.minHealthFactor == 0
                || (!MarginTypes.opens(a.operation)
                    && a.operation != MarginTypes.Operation.REDUCE
                    && a.operation != MarginTypes.Operation.CLOSE
                    && a.operation != MarginTypes.Operation.UNLOOP)
        ) return;
        uint256 current = healthFactor();
        if (current < a.minHealthFactor) revert UnsafeHealthFactor(current, a.minHealthFactor);
    }

    /// @dev Status summarizes debt and pending proceeds across all markets. CLOSED can still
    /// hold supplied collateral, which remains withdrawable through a debt-free CLOSE.
    function _updateStatus() private {
        (, uint256 totalDebt,,,,) = AAVE.getUserAccountData(address(this));
        if (totalDebt != 0) {
            status = Status.OPEN;
            return;
        }
        status = pendingAssetCount != 0 ? Status.PENDING_SHIELD : Status.CLOSED;
    }

    function _flash(
        MarginTypes.Action calldata action,
        address asset,
        uint256 amount,
        Balances memory balances
    ) private {
        bytes memory params = abi.encode(action, balances);
        activeFlash = keccak256(abi.encode(asset, amount, params));
        AAVE.flashLoanSimple(address(this), asset, amount, params, 0);
        if (activeFlash != bytes32(0)) revert FlashCallbackMissing();
        IERC20(asset).forceApprove(address(AAVE), 0);
    }

    /// @dev LOOP and UNLOOP act only on this deployment's WETH debt and Lido wstETH collateral.
    /// LOOP's WETH margin is already excluded from the caller's debt-asset baseline `baseD`.
    function _stakedLoop(MarginTypes.Action calldata a, uint256 baseC, uint256 baseD, uint256 startingDebt) private {
        bool stakedMarket = address(WETH) != address(0) && a.debt == address(WETH) && a.collateral == address(WSTETH);
        if (!stakedMarket) revert NotStakedMarket();
        if (a.pendingShield) revert PendingShieldNotAllowed();
        if (a.operation == MarginTypes.Operation.UNLOOP) _unloop(a);
        else _openLoop(a, baseC, baseD, startingDebt);
    }

    /// @dev LOOP: enter the signed E-mode, then stake margin plus a debt-mode WETH flash loan.
    function _openLoop(MarginTypes.Action calldata a, uint256 baseC, uint256 baseD, uint256 startingDebt) private {
        if (a.margin == 0) revert ZeroMargin();
        if (a.flashAmount == 0) revert ZeroFlashAmount();
        if (a.maxDebt == 0) revert ZeroDebtLimit();
        if (a.withdrawAmount != 0) revert UnusedWithdrawAmount();
        if (a.eModeCategory != 0 && AAVE.getUserEMode(address(this)) != a.eModeCategory) {
            AAVE.setUserEMode(a.eModeCategory);
        }
        _loop(a, baseC, baseD);
        _checkDebtLimit(debtBalance(), startingDebt + a.maxDebt);
    }

    /// @dev UNLOOP: a flash swap buys the WETH debt with wstETH; the rest of the withdrawal is released.
    function _unloop(MarginTypes.Action calldata a) private {
        if (a.margin != 0) revert UnexpectedMargin();
        uint256 outstanding = debtBalance();
        _checkDebtLimit(outstanding, a.maxDebt);
        bool all = a.flashAmount == 0;
        uint256 repay = all ? outstanding : a.flashAmount;
        if (repay > outstanding) revert RepayExceedsDebt(repay, outstanding);
        if (repay != 0) {
            _swap(
                collateral, debt, repay, a.maxSwapInput, a.sqrtPriceLimitX96, abi.encode(repay, a.withdrawAmount, all)
            );
            if (all) {
                uint256 remaining = debtBalance();
                if (remaining != 0) revert DebtRemains(remaining);
            }
        } else if (IERC20(AAVE.getReserveData(address(collateral)).aTokenAddress).balanceOf(address(this)) != 0) {
            // Repayment (including by a third party) can leave supplied collateral without debt.
            // No flash swap is needed; Aave still enforces any other market's shared collateral needs.
            withdrawnCollateral = AAVE.withdraw(address(collateral), _closeWithdrawal(a.withdrawAmount), address(this));
        }
    }

    /// @dev Debt-mode flash loan: Aave transfers `flashAmount` WETH, runs the multi-asset callback,
    /// then opens that amount as this account's variable debt, validated at the account's E-mode.
    function _loop(MarginTypes.Action calldata a, uint256 baseC, uint256 baseD) private {
        bytes memory params = abi.encode(a, baseC, baseD);
        address[] memory assets = new address[](1);
        uint256[] memory amounts = new uint256[](1);
        uint256[] memory modes = new uint256[](1);
        assets[0] = address(WETH);
        amounts[0] = a.flashAmount;
        modes[0] = VARIABLE_RATE_MODE;
        activeFlash = keccak256(abi.encode(address(WETH), a.flashAmount, params));
        AAVE.flashLoan(address(this), assets, amounts, modes, address(this), params, 0);
        if (activeFlash != bytes32(0)) revert FlashCallbackMissing();
    }

    /// @dev Paused Lido staking or an exhausted stake limit reverts the whole action.
    function _stake(uint256 amount) private returns (uint256 minted) {
        uint256 before = WSTETH.balanceOf(address(this));
        IERC20(address(WETH)).forceApprove(address(STAKING), amount);
        STAKING.stake(amount);
        IERC20(address(WETH)).forceApprove(address(STAKING), 0);
        minted = WSTETH.balanceOf(address(this)) - before;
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

    function _supply(uint256 amount) private {
        collateral.forceApprove(address(AAVE), amount);
        AAVE.supply(address(collateral), amount, address(this), 0);
        collateral.forceApprove(address(AAVE), 0);
    }

    /// @dev Exact-output swap. Nonempty `data` makes it an UNLOOP flash swap: the callback spends
    /// the output on Aave repayment, so the output balance does not grow.
    function _swap(
        IERC20 input,
        IERC20 output,
        uint256 exactOutput,
        uint256 maximum,
        uint160 limit,
        bytes memory data
    ) private {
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
        uint256 beforeOutput = output.balanceOf(address(this));
        // exactOutput was bounded by int256.max above.
        // forge-lint: disable-next-line(unsafe-typecast)
        IUniswapV3Pool(target).swap(address(this), zeroForOne, -int256(exactOutput), limit, data);
        swapPool = address(0);
        swapBudget = 0;
        if (data.length != 0) {
            if (swapContext != bytes32(0)) revert SwapCallbackMissing();
        } else {
            uint256 received = output.balanceOf(address(this)) - beforeOutput;
            if (received != exactOutput) revert InexactSwapOutput(received, exactOutput);
        }
    }

    /// @dev UNLOOP's flash-swap step. The pool has already sent the WETH, which repays Aave before
    /// the released wstETH pays the pool. Bound to this swap's data, so it runs exactly once.
    function _unwind(bytes calldata data, uint256 received) private {
        if (keccak256(data) != swapContext) revert SwapCallbackMismatch();
        swapContext = bytes32(0);
        (uint256 repay, uint256 withdrawAmount, bool all) = abi.decode(data, (uint256, uint256, bool));
        if (received != repay) revert InexactSwapOutput(received, repay);
        debt.forceApprove(address(AAVE), repay);
        AAVE.repay(address(debt), all ? type(uint256).max : repay, VARIABLE_RATE_MODE, address(this));
        debt.forceApprove(address(AAVE), 0);
        withdrawnCollateral = AAVE.withdraw(address(collateral), _closeWithdrawal(withdrawAmount), address(this));
    }
}
