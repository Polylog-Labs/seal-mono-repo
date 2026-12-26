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
import {Math} from "@oz/utils/math/Math.sol";
import {IAaveV3} from "../seal/pool/IAaveV3.sol";
import {MarginConstants} from "./MarginConstants.sol";

/// @notice Signed actions for margin markets that share an account-wide Aave health factor.
/// @dev Operation numbers and field order must match the SDK's EIP-712 encoding.
library MarginTypes {
    /// @notice Funded operations bring margin into the account. Exits release collateral or pending proceeds.
    enum Operation {
        OPEN,
        ADD_COLLATERAL,
        REPAY,
        REDUCE,
        CLOSE,
        SHIELD,
        WITHDRAW_PENDING,
        /// @dev Supply wstETH minted from WETH margin and a premium-free variable-debt flash loan.
        /// The signed minimum applies to wstETH minted.
        LOOP,
        /// @dev A Uniswap flash swap repays WETH debt before withdrawing wstETH to pay the pool.
        /// Zero flashAmount repays all debt. A debt-free account withdraws without a swap.
        UNLOOP
    }

    /// @notice One signed margin action. All amounts are token base units.
    /// @dev Public actions must leave private settlement fields unset.
    struct Action {
        Operation operation;
        address account;
        address controller;
        address collateral;
        address debt;
        bytes32 salt;
        uint24 poolFee;
        uint256 nonce;
        uint256 deadline;
        uint256 margin;
        uint256 flashAmount;
        uint256 maxDebt;
        /// @dev REDUCE withdraws this amount. CLOSE and UNLOOP interpret zero as all collateral.
        /// A partial withdrawal leaves shared collateral backing other markets.
        uint256 withdrawAmount;
        uint256 maxProtocolFee;
        uint256 maxSwapInput;
        uint256 maxFlashFee;
        uint160 sqrtPriceLimitX96;
        /// @dev Deposit precommitment for a pool-funded exit. Zero on funded actions.
        uint256 outputPrecommitment;
        /// @dev Deposit precommitment for surplus funding or a REPAY overpayment.
        uint256 refundPrecommitment;
        uint256 minAssetsOut;
        uint256 minSharesOut;
        uint256 minRefundShares;
        address relayer;
        uint256 relayerFee;
        /// @dev Deposit hint paired with the exit or refund precommitment.
        bytes32 recoveryHash;
        address payoutRecipient;
        /// @dev CLOSE may keep the net proceeds on the account for a later SHIELD.
        bool pendingShield;
        /// @dev Post-action Aave health floor (1e18 = 1.0). Zero disables the check where permitted.
        /// The pool-funded adapter requires >1e18 on OPEN, LOOP, REDUCE and partial UNLOOP.
        /// ADD_COLLATERAL and REPAY ignore it.
        uint256 minHealthFactor;
        /// @dev A first OPEN or a LOOP can select Aave eMode. Zero keeps the current category.
        uint8 eModeCategory;
        /// @dev Idle token for private refunds and exits. Zero denotes ETH for WETH settlement.
        /// Public actions and deferred deposits must leave this field zero.
        address settlementPosition;
    }

    /// @dev EIP-712 type string of `MarginAction`.
    string internal constant ACTION_TYPE =
        "MarginAction(uint8 operation,address account,address controller,address collateral,address debt,bytes32 salt,uint24 poolFee,uint256 nonce,uint256 deadline,uint256 margin,uint256 flashAmount,uint256 maxDebt,uint256 withdrawAmount,uint256 maxProtocolFee,uint256 maxSwapInput,uint256 maxFlashFee,uint160 sqrtPriceLimitX96,uint256 outputPrecommitment,uint256 refundPrecommitment,uint256 minAssetsOut,uint256 minSharesOut,uint256 minRefundShares,address relayer,uint256 relayerFee,bytes32 recoveryHash,address payoutRecipient,bool pendingShield,uint256 minHealthFactor,uint8 eModeCategory,address settlementPosition)";
    /// @dev EIP-712 type hash of `MarginAction`.
    bytes32 internal constant ACTION_TYPEHASH = keccak256(bytes(ACTION_TYPE));
    /// @dev A batch signature commits to the exact order of actions on one account.
    bytes32 internal constant BATCH_TYPEHASH =
        keccak256(bytes(string.concat("MarginBatch(MarginAction[] actions)", ACTION_TYPE)));
    /// @dev Bound the number of actions authorized by one batch signature.
    uint256 internal constant MAX_BATCH_ACTIONS = 8;

    /// @notice OPEN and LOOP may create an account and register a market.
    function opens(Operation operation) internal pure returns (bool) {
        return operation == Operation.OPEN || operation == Operation.LOOP;
    }

    /// @notice OPEN, ADD_COLLATERAL, REPAY and LOOP require incoming margin.
    function funded(Operation operation) internal pure returns (bool) {
        return operation <= Operation.REPAY || operation == Operation.LOOP;
    }

    /// @notice REPAY and LOOP use the debt token. Other funded actions use collateral.
    function input(Action calldata action) internal pure returns (address) {
        return
            action.operation == Operation.REPAY || action.operation == Operation.LOOP ? action.debt : action.collateral;
    }

    /// @notice Refund unused funding in the input token and settle exits in collateral.
    function settled(Action calldata action) internal pure returns (address) {
        return funded(action.operation) ? input(action) : action.collateral;
    }

    /// @dev Split before multiplying to round down without overflowing a full-width withdrawal.
    /// The caller supplies a rate bounded by the protocol ceiling.
    function closingFee(uint256 withdrawn, uint256 feeBps) internal pure returns (uint256) {
        uint256 denominator = MarginConstants.FEE_DENOMINATOR;
        uint256 quotient = withdrawn / denominator;
        uint256 remainder = withdrawn % denominator;
        // The remainder term recovers the fractional contribution before rounding down.
        // forge-lint: disable-next-line(divide-before-multiply)
        return quotient * feeBps + (remainder * feeBps) / denominator;
    }

    /// @dev Fees and the signed net minimum must all fit in gross proceeds.
    /// An overflowing sum always fails, with the diagnostic capped at uint256.max.
    function coversExitMinimum(
        Action calldata action,
        uint256 proceeds,
        uint256 protocolFee
    ) internal pure returns (bool covered, uint256 required) {
        (bool feesFit, uint256 fees) = Math.tryAdd(protocolFee, action.relayerFee);
        (bool totalFits, uint256 total) = Math.tryAdd(fees, action.minAssetsOut);
        if (!feesFit || !totalFits) return (false, type(uint256).max);
        return (proceeds >= total, total);
    }

    /// @notice The final collateral transfer credited less than the signed net minimum.
    error PayoutBelowMinimum(uint256 received, uint256 minimum);

    /// @dev Snapshot after paying the relayer, even when the relayer is also the recipient.
    // Each exit in a bounded batch must deliver its own signed minimum or unwind all exits.
    function payProceeds(IERC20 token, address recipient, uint256 amount, uint256 minimum) internal {
        if (amount == 0) return; // coversExitMinimum already checked the net amount.
        // forge-lint: disable-next-line
        uint256 balanceBefore = token.balanceOf(recipient);
        SafeERC20.safeTransfer(token, recipient, amount);
        // forge-lint: disable-next-line
        uint256 received = token.balanceOf(recipient) - balanceBefore;
        // forge-lint: disable-next-line
        if (received < minimum) revert PayoutBelowMinimum(received, minimum);
    }

    /// @dev Use the same salt for address prediction and deployment on both adapters.
    function accountSalt(address controller, bytes32 salt) internal pure returns (bytes32) {
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(abi.encode(controller, salt));
    }

    /// @notice All fields are static, so the action encodes in place after its type hash.
    function hash(Action calldata action) internal pure returns (bytes32) {
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(abi.encode(ACTION_TYPEHASH, action));
    }

    /// @notice EIP-712 array encoding hashes the concatenated action hashes in order.
    function hashBatch(Action[] calldata actions) internal pure returns (bytes32) {
        bytes32[] memory hashes = new bytes32[](actions.length);
        for (uint256 i; i < actions.length; ++i) {
            hashes[i] = hash(actions[i]);
        }
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(abi.encode(BATCH_TYPEHASH, keccak256(abi.encodePacked(hashes))));
    }
}

/// @notice The Aave V3 pool functions margin accounts use, beyond the pool's own `IAaveV3`.
interface IMarginAave is IAaveV3 {
    function borrow(address asset, uint256 amount, uint256 rateMode, uint16 referral, address onBehalfOf) external;
    function repay(address asset, uint256 amount, uint256 rateMode, address onBehalfOf) external returns (uint256);
    function flashLoanSimple(
        address receiver,
        address asset,
        uint256 amount,
        bytes calldata params,
        uint16 referral
    ) external;
    /// @dev With interest rate mode 2, the received amount opens as `onBehalfOf` variable debt after
    /// the callback instead of being repaid, and Aave charges no premium.
    function flashLoan(
        address receiver,
        address[] calldata assets,
        uint256[] calldata amounts,
        uint256[] calldata interestRateModes,
        address onBehalfOf,
        bytes calldata params,
        uint16 referral
    ) external;
    function setUserEMode(uint8 categoryId) external;
    function getUserEMode(address user) external view returns (uint256);
    function getIsEModeCategoryIsolated(uint8 categoryId) external view returns (bool);
    function getEModeCategoryCollateralBitmap(uint8 categoryId) external view returns (uint128);
    function getReserveAddressById(uint16 id) external view returns (address);
    /// @dev Enabling fails while the asset's LTV for the account is zero. Disabling fails if the health
    /// factor would fall below 1.0, or if another counted collateral has LTV zero and the asset does not.
    function setUserUseReserveAsCollateral(address asset, bool useAsCollateral) external;
    /// @dev Aave's UserConfigurationMap is one word. Bit 2i is set while the user borrows reserve i,
    /// and bit 2i + 1 while reserve i counts as the user's collateral.
    function getUserConfiguration(address user) external view returns (uint256);
    function getUserAccountData(address user)
        external
        view
        returns (
            uint256 collateralBase,
            uint256 debtBase,
            uint256 availableBorrowBase,
            uint256 liquidationThreshold,
            uint256 ltv,
            uint256 healthFactor
        );
    function ADDRESSES_PROVIDER() external view returns (address);
    function FLASHLOAN_PREMIUM_TOTAL() external view returns (uint128);
}

/// @notice Wrapped ether, as the Lido staking route unwraps it.
interface IMarginWETH is IERC20 {
    function withdraw(uint256 amount) external;
}
