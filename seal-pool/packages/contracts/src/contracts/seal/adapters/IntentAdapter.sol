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

import {Position} from "../libraries/Position.sol";
import {TokenCalls} from "../libraries/TokenCalls.sol";
import {IIntentSolver, IntentFill} from "../routing/IIntentSolver.sol";
import {SealPool} from "../pool/SealPool.sol";
import {TransactPV} from "../verifiers/TransactPV.sol";

interface IERC20Bal {
    function balanceOf(address) external view returns (uint256);
}

/// @notice A private Dutch auction order. The proof binds every term through the intent hash.
/// @param sellPosition Position from which the proof withdraws exactly sellShares.
/// @param sellShares Number of position shares sold. The tokens paid out depend on the position's mode.
/// @param buyPosition Idle or Aave position for the owner's new note.
/// @param startAmount Buy tokens for a fill at or before `auctionStart`.
/// @param endAmount Minimum amount the owner receives, in the buy token's smallest units.
/// @param auctionStart When the price starts to fall from `startAmount`.
/// @param auctionEnd When the price reaches the floor. If equal to `auctionStart`, it drops just after this time.
/// @param expiresAt Last Unix timestamp at which the order can fill. Also the proof's context expiry.
/// @param receivePrecommitment `pre` of the owner's new note (SPEC §1.4).
/// @param nonce Makes the intent unique.
struct IntentTerms {
    uint256 sellPosition;
    uint128 sellShares;
    uint256 buyPosition;
    uint128 startAmount;
    uint128 endAmount;
    uint64 auctionStart;
    uint64 auctionEnd;
    uint64 expiresAt;
    bytes32 receivePrecommitment;
    bytes32 nonce;
}

/// @notice A solver-submitted order. The proof pays this adapter with zero relayer and fee,
/// binding the intent hash, memo, hint and order expiry.
/// @param terms The positions, shares to sell, price schedule, expiry, receive precommitment and nonce.
/// @param proof The owner's zero-knowledge proof authorizing the withdrawal of `sellShares` to this adapter.
/// @param pv The proof's 76 public values, including the sell position, shares and context hash (SPEC §2.2).
/// @param memoHash Keccak-256 hash of the off-chain memo, or zero if no memo is bound.
/// @param hint Encrypted hint for recovering the owner's change and identifying the bought note, or zero if omitted.
struct Intent {
    IntentTerms terms;
    bytes proof;
    uint256[76] pv;
    bytes32 memoHash;
    bytes32 hint;
}

/// @notice Settle fixed-price or Dutch auction orders against proof-bound sell notes.
/// @dev Spending any input cancels the intent. Solvers pay the owner's full credit plus
/// a capped fee, so changing the fee cannot invalidate the proof-bound price schedule (SPEC §4.9).
contract IntentAdapter {
    /// Domain tag of intent hashes.
    bytes32 public constant INTENT_DOMAIN = keccak256("pq3.intent.dutch");
    /// The fill fee at deployment, in basis points.
    uint16 public constant INITIAL_FEE_BPS = 0;
    /// Maximum fill fee in basis points.
    uint16 public constant MAX_FEE_BPS = 25;
    /// Seconds between scheduling a fee increase and the earliest activation.
    uint256 public constant FEE_INCREASE_DELAY = 14 days;
    uint256 private constant BPS = 10_000;

    SealPool public immutable pool;
    /// Only the manager can set the fee or receive accrued fees.
    address public immutable POOL_MANAGER;
    /// Unclaimed fees per buy token. Address zero denotes ETH.
    mapping(address => uint256) public accruedFees;
    /// The fee in force, in basis points of the owner's credit (0 to MAX_FEE_BPS).
    uint16 public feeBps = INITIAL_FEE_BPS;
    /// Pending rate, valid only while feeAvailableAt is nonzero.
    uint16 public pendingFeeBps;
    /// Earliest activation timestamp, or zero if no increase is pending.
    uint64 public feeAvailableAt;
    bool private transient locked;

    event IntentFilled(
        bytes32 indexed id,
        address indexed solver,
        uint256 sellPosition,
        uint256 buyPosition,
        uint256 sellAmount,
        uint256 credit,
        uint256 fee,
        uint256 shares,
        bytes32 commitment
    );
    /// A fee increase was scheduled, activatable from `availableAt`.
    event FeeScheduled(uint16 bps, uint256 availableAt);
    /// The fee in force changed.
    event FeeChanged(uint16 bps);
    /// Accrued fees in `token` were paid to `POOL_MANAGER`.
    event FeesClaimed(address indexed token, uint256 amount);

    error Reentrancy();
    error NoCode();
    error EmptyFill();
    error IntentExpired(bytes32 id);
    error ZeroSellShares();
    error ZeroFloor();
    error RisingAuction();
    error AuctionEndsBeforeStart();
    error AuctionOutlastsIntent();
    error SamePosition();
    error BadBuyPosition();
    error ZeroPrecommitment();
    error SellMismatch();
    error ContextMismatch();
    error NullifierSpent();
    error UnknownRoot();
    error InvalidProof();
    error NothingWithdrawn();
    error Underpaid(uint256 received, uint256 owed);
    error TokenCallFailed();
    error EthTransferFailed();
    error Unauthorized();
    error FeeAboveMaximum(uint16 bps);
    error NoPendingFee();
    error FeeNotReady(uint64 availableAt);

    modifier nonReentrant() {
        if (locked) revert Reentrancy();
        locked = true;
        _;
        locked = false;
    }

    /// @param pool_ Pool whose manager controls the fill fee.
    constructor(SealPool pool_) {
        if (address(pool_).code.length == 0) revert NoCode();
        pool = pool_;
        POOL_MANAGER = pool_.POOL_MANAGER();
    }

    /// Pool payouts of ETH sells, and ETH a solver owes for ETH buys.
    receive() external payable {}

    /// @notice Commit the order terms to this chain and adapter.
    function intentHash(IntentTerms calldata terms) public view returns (bytes32) {
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(abi.encode(INTENT_DOMAIN, block.chainid, address(this), terms));
    }

    /// @notice Quote owner credit at the given time. Rounding the decay down favors the owner.
    /// If both timestamps coincide, `startAmount` applies through that second and `endAmount` thereafter.
    function amountAt(IntentTerms calldata t, uint256 time) public pure returns (uint256) {
        IntentTerms calldata terms = t;
        if (time <= terms.auctionStart) return terms.startAmount;
        if (time >= terms.auctionEnd) return terms.endAmount;
        uint256 decay = uint256(terms.startAmount - terms.endAmount) * (time - terms.auctionStart)
            / (terms.auctionEnd - terms.auctionStart);
        return terms.startAmount - decay;
    }

    /// @notice Return the solver's total payment and the fee, rounded down in buy-token units.
    function owed(uint256 credit) public view returns (uint256 buyAmount, uint256 fee) {
        // Auction credit fits in 128 bits and the rate cannot exceed 25 bps.
        fee = credit * feeBps / BPS;
        buyAmount = credit + fee;
    }

    /// @notice Check admission and quote the current fill without transferring funds.
    /// @dev Reserve liquidity and token delivery are checked only during a fill.
    /// @return id Hash of the proof-bound order terms.
    /// @return credit Buy tokens deposited for the owner.
    /// @return buyAmount Buy tokens owed by the solver, including the fill fee.
    function validate(Intent calldata intent) external view returns (bytes32 id, uint256 credit, uint256 buyAmount) {
        id = _validateTermsAndSale(intent);
        _validateContext(intent, id);
        _validateInputs(intent.pv);
        _validateBuyPosition(intent.terms.buyPosition);
        if (!pool.verifier().verify(intent.proof, intent.pv)) revert InvalidProof();

        credit = amountAt(intent.terms, block.timestamp);
        (buyAmount,) = owed(credit);
    }

    /// @notice Execute all fills atomically and refund any excess ETH to the solver.
    /// @dev All sales precede the callback and collection of buy tokens so opposing orders
    /// can fund each other within the same transaction.
    function fill(
        Intent[] calldata intents,
        bytes calldata data
    ) external payable nonReentrant returns (IntentFill[] memory fills) {
        uint256 count = intents.length;
        if (count == 0) revert EmptyFill();
        fills = new IntentFill[](count);
        for (uint256 i = 0; i < count; ++i) {
            fills[i] = _openFill(intents[i]);
        }
        // The callback funds the buy legs while the fill and fee lock is held.
        // forge-lint: disable-next-line
        if (data.length != 0) IIntentSolver(msg.sender).intentCallback(fills, data);
        for (uint256 i = 0; i < count; ++i) {
            _settleFill(intents[i].terms, fills[i]);
        }
        uint256 refund = address(this).balance - accruedFees[address(0)];
        if (refund != 0) _pay(address(0), msg.sender, refund);
    }

    // --- Fees ---

    /// @notice Replace a pending change. Only increases require a delay.
    /// @dev Only the pool manager may set fees. The lock fixes the fee throughout each fill.
    function setFee(uint16 bps) external nonReentrant {
        if (msg.sender != POOL_MANAGER) revert Unauthorized();
        if (bps > MAX_FEE_BPS) revert FeeAboveMaximum(bps);
        feeAvailableAt = 0;
        if (bps > feeBps) {
            pendingFeeBps = bps;
            // forge-lint: disable-next-line(unsafe-typecast)
            uint64 availableAt = uint64(block.timestamp + FEE_INCREASE_DELAY);
            feeAvailableAt = availableAt;
            emit FeeScheduled(bps, availableAt);
        } else {
            feeBps = bps;
            emit FeeChanged(bps);
        }
    }

    /// @notice Activate a scheduled increase after the delay. Anyone may call this function.
    function activateFee() external nonReentrant {
        uint64 availableAt = feeAvailableAt;
        if (availableAt == 0) revert NoPendingFee();
        // Fee increases use the same on-chain clock as the notice period.
        // forge-lint: disable-next-line
        if (block.timestamp < availableAt) revert FeeNotReady(availableAt);
        feeAvailableAt = 0;
        uint16 bps = pendingFeeBps;
        feeBps = bps;
        emit FeeChanged(bps);
    }

    /// @notice Send all accrued fees in the specified token to the manager.
    function claimFees(address token) external nonReentrant returns (uint256 amount) {
        amount = accruedFees[token];
        accruedFees[token] = 0;
        _pay(token, POOL_MANAGER, amount);
        // The balance was cleared before payment. The lock covers payment and its receipt.
        // forge-lint: disable-next-line
        emit FeesClaimed(token, amount);
    }

    // --- Admission ---

    /// Admission and execution apply the same sale checks. During a fill, the pool checks
    /// the remaining spend conditions in transactForAction.
    // The fill is atomic. Any invalid order, including one past its signed deadline, cancels all legs.
    function _validateTermsAndSale(Intent calldata intent) private view returns (bytes32 id) {
        IntentTerms calldata terms = intent.terms;
        id = intentHash(terms);
        // forge-lint: disable-next-line
        if (block.timestamp > terms.expiresAt) revert IntentExpired(id);
        // forge-lint: disable-next-line
        if (terms.sellShares == 0) revert ZeroSellShares();
        // forge-lint: disable-next-line
        if (terms.endAmount == 0) revert ZeroFloor();
        // forge-lint: disable-next-line
        if (terms.startAmount < terms.endAmount) revert RisingAuction();
        // forge-lint: disable-next-line
        if (terms.auctionStart > terms.auctionEnd) revert AuctionEndsBeforeStart();
        // forge-lint: disable-next-line
        if (terms.auctionEnd > terms.expiresAt) revert AuctionOutlastsIntent();
        // forge-lint: disable-next-line
        if (terms.sellPosition == terms.buyPosition) revert SamePosition();
        // forge-lint: disable-next-line
        if (terms.receivePrecommitment == bytes32(0)) revert ZeroPrecommitment();
        if (
            TransactPV.positionId(intent.pv) != terms.sellPosition
                || TransactPV.publicOut(intent.pv) != terms.sellShares
        ) {
            // forge-lint: disable-next-line
            revert SellMismatch();
        }
    }

    function _validateContext(Intent calldata intent, bytes32 id) private view {
        uint256[8] memory expected =
            pool.transactCtx(address(this), address(0), 0, id, intent.memoHash, intent.hint, intent.terms.expiresAt);
        if (!TransactPV.ctxMatches(intent.pv, expected)) revert ContextMismatch();
    }

    function _validateInputs(uint256[76] calldata values) private view {
        // Admission may accept the current tree without committing it.
        bytes32 root = TransactPV.root(values);
        if (!pool.knownRoot(root) && root != pool.currentRoot()) revert UnknownRoot();
        if (
            pool.nullifierSpent(TransactPV.nullifier(values, 0)) || pool.nullifierSpent(TransactPV.nullifier(values, 1))
        ) {
            revert NullifierSpent();
        }
    }

    function _validateBuyPosition(uint256 position) private view {
        // The pool checks the full mode, including any unexpected high bits, before registration.
        if (
            pool.positionId(Position.token(position), Position.mode(position)) != position || !pool.registered(position)
        ) {
            revert BadBuyPosition();
        }
    }

    // --- Fills ---

    // Each sale must withdraw a positive amount under the fill lock before the callback.
    function _openFill(Intent calldata intent) private returns (IntentFill memory fillInfo) {
        IntentTerms calldata terms = intent.terms;
        fillInfo.id = _validateTermsAndSale(intent);
        fillInfo.sellToken = Position.token(terms.sellPosition);

        uint256 balanceBefore = _balance(fillInfo.sellToken);
        // forge-lint: disable-next-item
        pool.transactForAction(
            intent.proof, intent.pv, address(0), 0, fillInfo.id, intent.memoHash, intent.hint, terms.expiresAt
        );
        fillInfo.sellAmount = _balance(fillInfo.sellToken) - balanceBefore;
        // forge-lint: disable-next-line
        if (fillInfo.sellAmount == 0) revert NothingWithdrawn();
        _pay(fillInfo.sellToken, msg.sender, fillInfo.sellAmount);

        fillInfo.buyToken = Position.token(terms.buyPosition);
        fillInfo.credit = amountAt(terms, block.timestamp);
        (fillInfo.buyAmount,) = owed(fillInfo.credit);
    }

    // The locked fill must fund every buy leg. Each event includes the commitment returned by that deposit.
    function _settleFill(IntentTerms calldata terms, IntentFill memory fillInfo) private {
        uint256 mode = Position.mode(terms.buyPosition);
        uint256 fee = fillInfo.buyAmount - fillInfo.credit;
        address token = fillInfo.buyToken;
        uint256 credit = fillInfo.credit;
        bytes32 commitment;
        uint256 shares;
        if (token == address(0)) {
            // Fees from this and previous fills cannot fund another order.
            uint256 available = address(this).balance - accruedFees[address(0)];
            // forge-lint: disable-next-line
            if (available < fillInfo.buyAmount) revert Underpaid(available, fillInfo.buyAmount);
        } else {
            _collectBuyTokens(token, fillInfo.buyAmount);
        }

        // Only funded fills accrue a fee. Reserve it before approving or depositing the credit.
        accruedFees[token] += fee;
        if (token == address(0)) {
            // forge-lint: disable-next-item
            (commitment, shares) =
                pool.deposit{value: credit}(address(0), credit, terms.receivePrecommitment, mode, bytes32(0));
        } else {
            // The pool consumes exactly the allowance for the owner's credit.
            // forge-lint: disable-next-line
            if (!TokenCalls.approve(token, address(pool), credit)) revert TokenCallFailed();
            // forge-lint: disable-next-line
            (commitment, shares) = pool.deposit(token, credit, terms.receivePrecommitment, mode, bytes32(0));
        }
        // forge-lint: disable-next-item
        emit IntentFilled(
            fillInfo.id,
            msg.sender,
            terms.sellPosition,
            terms.buyPosition,
            fillInfo.sellAmount,
            credit,
            fee,
            shares,
            commitment
        );
    }

    // An inexact transfer must unwind the whole fill. Measure each leg separately.
    function _collectBuyTokens(address token, uint256 amount) private {
        // forge-lint: disable-next-line
        uint256 balanceBefore = IERC20Bal(token).balanceOf(address(this));
        // forge-lint: disable-next-line
        if (!TokenCalls.transferFrom(token, msg.sender, address(this), amount)) revert TokenCallFailed();
        // forge-lint: disable-next-line
        uint256 received = IERC20Bal(token).balanceOf(address(this)) - balanceBefore;
        // forge-lint: disable-next-line
        if (received != amount) revert Underpaid(received, amount);
    }

    function _balance(address token) private view returns (uint256) {
        // Measure the sale token before and after each withdrawal.
        // forge-lint: disable-next-line
        return token == address(0) ? address(this).balance : IERC20Bal(token).balanceOf(address(this));
    }

    // The lock covers every payment. Only the solver receives sale proceeds and refunds. Fees go to the manager.
    function _pay(address token, address to, uint256 amount) private {
        if (token == address(0)) {
            // forge-lint: disable-next-line
            (bool success,) = to.call{value: amount}("");
            // forge-lint: disable-next-line
            if (!success) revert EthTransferFailed();
        } else if (!TokenCalls.transfer(token, to, amount)) {
            // forge-lint: disable-next-line
            revert TokenCallFailed();
        }
    }
}
