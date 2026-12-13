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

/// @notice Each action selects a collateral/debt pair within a user-controlled account. Markets
/// share account-wide Aave health. OPEN is identical for longs (volatile collateral) and shorts
/// (volatile debt). Amounts are token base units.
/// @dev Every action is an EIP-712 `MarginAction`. All members are static, so the struct hash is
/// `keccak256(abi.encode(ACTION_TYPEHASH, action))`. Keep this order identical to the SDK.
/// LOOP is appended so earlier operation numbers, and signatures over them, keep their meaning.
library MarginTypes {
    /// @notice What an action does to its account. Funded operations (OPEN, ADD_COLLATERAL, REPAY, LOOP) bring
    /// `margin` in; the others release collateral or pending proceeds.
    enum Operation {
        OPEN,
        ADD_COLLATERAL,
        REPAY,
        REDUCE,
        CLOSE,
        SHIELD,
        WITHDRAW_PENDING,
        /// @dev Staked yield loop: `margin` is WETH (the debt asset). `flashAmount` of WETH is
        /// flash-borrowed in Aave's variable-debt mode, so it opens as debt with no premium. Margin and
        /// loan are staked through Lido into wstETH (the collateral) and supplied. `eModeCategory` is
        /// the Aave E-mode category entered before borrowing (zero keeps the current one) and
        /// `minAssetsOut` is the least wstETH the stake may mint.
        LOOP,
        /// @dev Unwinds a LOOP through a Uniswap flash swap instead of an Aave flash loan, so no flash
        /// premium is paid. The pool sends `flashAmount` WETH first (zero means all debt); the account
        /// repays it, withdraws `withdrawAmount` wstETH (zero means all) and pays the pool at most
        /// `maxSwapInput` wstETH. The rest is released. If debt is already zero, withdraws without a
        /// swap. REDUCE and CLOSE also still unwind a loop.
        UNLOOP
    }

    /// @notice One signed margin action. Amounts are token base units.
    /// @dev Members are documented where their meaning depends on the operation. `outputPrecommitment`,
    /// `refundPrecommitment`, `minSharesOut`, `minRefundShares`, `recoveryHash`, `payoutRecipient`,
    /// `pendingShield` and `settlementPosition` belong to private-note settlement and must be zero on the
    /// public adapter.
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
        /// @dev REDUCE: collateral to withdraw. CLOSE and UNLOOP: zero withdraws all of the selected
        /// collateral; a nonzero amount withdraws only that much, leaving shared collateral backing other
        /// markets. Zero on every other operation.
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
        /// @dev LOOP: the Aave E-mode category to enter before borrowing; zero keeps the account's current
        /// category. Zero on every other operation.
        uint8 eModeCategory;
        /// @dev Pool-funded adapter: idle settlement token (zero for native ETH). Refund the input
        /// on funded actions and deposit collateral on exits. WETH may settle as ETH.
        /// Zero for the public adapter and deferred deposits.
        address settlementPosition;
    }

    /// @dev EIP-712 type string of `MarginAction`.
    string internal constant ACTION_TYPE =
        "MarginAction(uint8 operation,address account,address controller,address collateral,address debt,bytes32 salt,uint24 poolFee,uint256 nonce,uint256 deadline,uint256 margin,uint256 flashAmount,uint256 maxDebt,uint256 withdrawAmount,uint256 maxProtocolFee,uint256 maxSwapInput,uint256 maxFlashFee,uint160 sqrtPriceLimitX96,uint256 outputPrecommitment,uint256 refundPrecommitment,uint256 minAssetsOut,uint256 minSharesOut,uint256 minRefundShares,address relayer,uint256 relayerFee,bytes32 recoveryHash,address payoutRecipient,bool pendingShield,uint256 minHealthFactor,uint8 eModeCategory,address settlementPosition)";
    /// @dev EIP-712 type hash of `MarginAction`.
    bytes32 internal constant ACTION_TYPEHASH = keccak256(bytes(ACTION_TYPE));
    /// @dev EIP-712 `MarginBatch(MarginAction[] actions)`: one signature authorizes an exact, ordered
    /// list of unfunded actions on one account, such as closing every market in one transaction.
    bytes32 internal constant BATCH_TYPEHASH =
        keccak256(bytes(string.concat("MarginBatch(MarginAction[] actions)", ACTION_TYPE)));
    /// @dev Bounds batch gas and signature scope; a cross-margin account rarely holds more markets.
    uint256 internal constant MAX_BATCH_ACTIONS = 8;

    /// @notice OPEN and LOOP may create an account and register a market.
    /// @param operation An operation.
    /// @return Whether it opens.
    function opens(Operation operation) internal pure returns (bool) {
        return operation == Operation.OPEN || operation == Operation.LOOP;
    }

    /// @notice OPEN, ADD_COLLATERAL, REPAY and LOOP bring `margin` into the account.
    /// @param operation An operation.
    /// @return Whether it is funded.
    function funded(Operation operation) internal pure returns (bool) {
        return operation <= Operation.REPAY || operation == Operation.LOOP;
    }

    /// @notice The token an action brings in: the debt asset for REPAY and LOOP, the collateral otherwise.
    /// @param action An action.
    /// @return The input token.
    function input(Action calldata action) internal pure returns (address) {
        return
            action.operation == Operation.REPAY || action.operation == Operation.LOOP ? action.debt : action.collateral;
    }

    /// @notice The token an action settles into a private note: its input token when funded, else its
    /// collateral.
    /// @param action An action.
    /// @return The settled token.
    function settled(Action calldata action) internal pure returns (address) {
        return funded(action.operation) ? input(action) : action.collateral;
    }

    /// @dev The gross proceeds must cover both fees and the controller's signed net minimum.
    /// An unrepresentable total always fails, even with maximum proceeds. In that case the
    /// diagnostic reports the largest representable requirement.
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
    function payProceeds(IERC20 token, address recipient, uint256 amount, uint256 minimum) internal {
        if (amount == 0) return; // coversExitMinimum already checked the net amount.
        uint256 beforeBalance = token.balanceOf(recipient);
        SafeERC20.safeTransfer(token, recipient, amount);
        uint256 received = token.balanceOf(recipient) - beforeBalance;
        if (received < minimum) revert PayoutBelowMinimum(received, minimum);
    }

    /// @notice EIP-712 struct hash. Static members encode in place, matching `encodeData`.
    /// @param action An action.
    /// @return The struct hash.
    function hash(Action calldata action) internal pure returns (bytes32) {
        return keccak256(abi.encode(ACTION_TYPEHASH, action));
    }

    /// @notice EIP-712 struct hash of a `MarginBatch`: the array member is the keccak256 of the
    /// concatenated member struct hashes, in order.
    /// @param actions The batch, in order.
    /// @return The struct hash.
    function hashBatch(Action[] calldata actions) internal pure returns (bytes32) {
        bytes32[] memory hashes = new bytes32[](actions.length);
        for (uint256 i; i < actions.length; ++i) {
            hashes[i] = hash(actions[i]);
        }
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
