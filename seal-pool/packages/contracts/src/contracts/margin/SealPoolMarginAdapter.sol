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
import {IWETH, SealPool} from "../seal/pool/SealPool.sol";
import {TransactPV} from "../seal/verifiers/TransactPV.sol";
import {IUniswapV3Factory} from "./IMarginSwap.sol";
import {MarginConstants} from "./MarginConstants.sol";
import {MarginFees} from "./MarginFees.sol";
import {IMarginAave, IMarginWETH, MarginTypes} from "./MarginTypes.sol";
import {SealMarginAccount} from "./SealMarginAccount.sol";

/// @notice Spend SEAL notes into an isolated Aave position and settle proceeds back to SEAL.
/// @dev The controller is a public signing address. Use a fresh key per account and a relayer.
/// Only the pool spend needs a STARK. The account, debt, collateral, trades and fees are public.
/// Each clone holds one pair for life. Exit routes may select another Uniswap fee tier.
contract SealPoolMarginAdapter is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice Ordinary direct spend with recipient = this adapter. The signed action supplies
    /// the relayer, fee, actionHash and expiry. The pool checks the entire proof context.
    struct Spend {
        bytes proof;
        uint256[124] pv;
        bytes32 memoHash;
        bytes32 hint;
    }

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

    /// @notice Scan salts and compare derived controller addresses locally to recover positions.
    event PositionOpened(address indexed account, address indexed controller, bytes32 indexed salt);
    /// @notice The commitment is zero if this step produced no new deposit.
    event Executed(address indexed account, MarginTypes.Operation operation, uint256 nonce, bytes32 commitment);
    event ProtocolFeeAccrued(address indexed token, uint256 amount);
    event ProtocolFeesClaimed(address indexed token, uint256 amount);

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

    /// @notice No external account creation. The first successful spend creates the clone.
    function accountFor(address controller, bytes32 salt) public view returns (address) {
        return
            Clones.predictDeterministicAddress(IMPLEMENTATION, keccak256(abi.encode(controller, salt)), address(this));
    }

    /// @notice The same digest is signed by the controller and bound by the funding proof.
    function actionHash(MarginTypes.Action calldata a) public view returns (bytes32) {
        return _hashTypedDataV4(MarginTypes.hash(a));
    }

    /// @notice OPEN, LOOP, ADD_COLLATERAL or REPAY from an idle or Aave note. For a new
    /// position use the proof's first nullifier as salt. A failure rolls back the spend.
    /// @return commitment New idle note for any excess funding or overpayment, zero otherwise.
    function fund(
        MarginTypes.Action calldata a,
        bytes calldata signature,
        Spend calldata spend
    ) external nonReentrant returns (bytes32 commitment) {
        if (
            !MarginTypes.funded(a.operation) || a.margin == 0 || a.maxProtocolFee != 0 || a.pendingShield
                || a.outputPrecommitment != 0 || a.minSharesOut != 0
        ) revert InvalidAction();
        if (a.relayerFee > a.margin / MarginConstants.RELAYER_FEE_DIVISOR) revert InvalidRelayer();
        bytes32 digest = _authorize(a, signature);
        IERC20 input = IERC20(MarginTypes.input(a));
        _checkSettlement(a, address(input));
        if (a.account.code.length == 0) {
            if (a.salt != TransactPV.nullifier(spend.pv, 0)) revert InvalidAccount();
            _open(a);
        }

        uint256 held = input.balanceOf(address(this));
        _withdraw(a, spend, digest, input);
        if (input.balanceOf(address(this)) - held < a.margin) revert InvalidFunding();
        uint256 beforeTransfer = input.balanceOf(a.account);
        input.safeTransfer(a.account, a.margin);
        if (input.balanceOf(a.account) - beforeTransfer != a.margin) revert InexactTransfer();
        SealMarginAccount(a.account).execute(a, 0);

        uint256 refund = input.balanceOf(address(this)) - held;
        commitment = _credit(a, input, refund, a.refundPrecommitment, a.minRefundShares);
        if (input.balanceOf(address(this)) != held) revert InexactTransfer();
        emit Executed(a.account, a.operation, a.nonce, commitment);
    }

    /// @notice REDUCE, CLOSE or UNLOOP using only a controller signature. CLOSE
    /// can explicitly defer the deposit in the account. SHIELD settles that balance later.
    /// No operation permits a wallet payout.
    function settle(
        MarginTypes.Action calldata a,
        bytes calldata signature
    ) external nonReentrant returns (bytes32 commitment) {
        if (
            MarginTypes.funded(a.operation) || a.operation == MarginTypes.Operation.WITHDRAW_PENDING || a.margin != 0
                || a.refundPrecommitment != 0 || a.minRefundShares != 0
        ) revert InvalidAction();
        _authorize(a, signature);
        if (a.pendingShield) {
            if (
                a.operation != MarginTypes.Operation.CLOSE || a.outputPrecommitment != 0 || a.minSharesOut != 0
                    || a.recoveryHash != 0 || a.settlementPosition != address(0)
            ) revert InvalidSettlement();
        } else {
            _checkSettlement(a, a.collateral);
        }
        IERC20 token = IERC20(a.collateral);
        uint256 held = token.balanceOf(address(this));
        (uint256 gross, uint256 fee) = SealMarginAccount(a.account).execute(a, FEES.privateFeeBps());
        if (a.relayerFee > gross / MarginConstants.RELAYER_FEE_DIVISOR) revert InvalidRelayer();
        (bool covered,) = MarginTypes.coversExitMinimum(a, gross, fee);
        if (!covered) revert BelowMinimum();
        if (fee != 0) {
            protocolFees[token] += fee;
            emit ProtocolFeeAccrued(a.collateral, fee);
        }
        if (a.relayerFee != 0) token.safeTransfer(a.relayer, a.relayerFee);
        if (!a.pendingShield) {
            commitment = _credit(a, token, gross - fee - a.relayerFee, a.outputPrecommitment, a.minSharesOut);
        }
        if (token.balanceOf(address(this)) != held + fee) revert InexactTransfer();
        emit Executed(a.account, a.operation, a.nonce, commitment);
    }

    /// @notice Permissionless payout to the fee policy's immutable manager.
    function claimFees(IERC20 token) external nonReentrant returns (uint256 amount) {
        amount = protocolFees[token];
        delete protocolFees[token];
        if (amount != 0) token.safeTransfer(FEES.POOL_MANAGER(), amount);
        emit ProtocolFeesClaimed(address(token), amount);
    }

    function _authorize(MarginTypes.Action calldata a, bytes calldata signature) private view returns (bytes32 digest) {
        if (a.collateral == a.debt || a.payoutRecipient != address(0) || block.timestamp > a.deadline) {
            revert InvalidAction();
        }
        bool partialUnloop = a.operation == MarginTypes.Operation.UNLOOP && a.flashAmount != 0;
        if (
            a.minHealthFactor <= 1e18
                && (MarginTypes.opens(a.operation) || a.operation == MarginTypes.Operation.REDUCE || partialUnloop)
        ) revert InvalidAction();
        if (a.relayerFee != 0 && (a.relayer == address(0) || msg.sender != a.relayer)) revert InvalidRelayer();
        digest = actionHash(a);
        if (ECDSA.recover(digest, signature) != a.controller) revert InvalidController();
        if (a.account != accountFor(a.controller, a.salt)) revert InvalidAccount();
        if (a.account.code.length == 0) {
            if (!MarginTypes.opens(a.operation) || a.nonce != 0) revert InvalidAccount();
        } else {
            SealMarginAccount account = SealMarginAccount(a.account);
            if (
                a.collateral != address(account.collateral()) || a.debt != address(account.debt())
                    || a.nonce != account.nonce()
            ) revert InvalidAccount();
        }
    }

    function _open(MarginTypes.Action calldata a) private {
        IMarginAave aave = SealMarginAccount(IMPLEMENTATION).AAVE();
        if (
            aave.getReserveData(a.collateral).aTokenAddress == address(0)
                || aave.getReserveData(a.debt).variableDebtTokenAddress == address(0)
        ) revert InvalidAccount();
        // Every market must have an idle route home, including wstETH for a LOOP.
        if (!POOL.registered(uint160(a.collateral)) && (a.collateral != address(weth) || !POOL.registered(0))) {
            revert InvalidSettlement();
        }
        address account = Clones.cloneDeterministic(IMPLEMENTATION, keccak256(abi.encode(a.controller, a.salt)));
        SealMarginAccount(account).initialize(a.controller, IERC20(a.collateral), IERC20(a.debt), a.poolFee);
        emit PositionOpened(account, a.controller, a.salt);
    }

    function _withdraw(MarginTypes.Action calldata a, Spend calldata s, bytes32 digest, IERC20 input) private {
        // The low 160 bits encode the token. The pool verifies the full position and spend.
        // forge-lint: disable-next-line(unsafe-typecast)
        address token = address(uint160(TransactPV.positionId(s.pv)));
        if ((token == address(0) ? address(weth) : token) != address(input)) revert InvalidFunding();
        uint256 beforeEth = address(this).balance;
        POOL.transactForAction(s.proof, s.pv, a.relayer, a.relayerFee, digest, s.memoHash, s.hint, a.deadline);
        if (token == address(0)) weth.deposit{value: address(this).balance - beforeEth}();
    }

    function _checkSettlement(MarginTypes.Action calldata a, address asset) private view {
        address token = a.settlementPosition;
        if ((token == address(0) ? address(weth) : token) != asset || !POOL.registered(uint160(token))) {
            revert InvalidSettlement();
        }
    }

    /// @dev Deposit only this action's balance change. Never approve or refund an existing balance.
    function _credit(
        MarginTypes.Action calldata a,
        IERC20 asset,
        uint256 amount,
        uint256 pre,
        uint256 minimum
    ) private returns (bytes32 commitment) {
        // Idle shares are exactly one per token base unit.
        if (amount < minimum) revert BelowMinimum();
        if (amount == 0) return bytes32(0);
        if (pre == 0 || a.recoveryHash == 0) revert InvalidSettlement();
        if (a.settlementPosition == address(0)) {
            weth.withdraw(amount);
            (commitment,) = POOL.deposit{value: amount}(address(0), amount, bytes32(pre), 0, a.recoveryHash);
        } else {
            asset.forceApprove(address(POOL), amount);
            (commitment,) = POOL.deposit(address(asset), amount, bytes32(pre), 0, a.recoveryHash);
            asset.forceApprove(address(POOL), 0);
        }
    }
}
