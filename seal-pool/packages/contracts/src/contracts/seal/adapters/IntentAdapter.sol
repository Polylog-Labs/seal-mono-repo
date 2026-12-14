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

import {IIntentSolver, IntentFill} from "../routing/IIntentSolver.sol";
import {SealPool} from "../pool/SealPool.sol";
import {TransactPV} from "../verifiers/TransactPV.sol";

interface IERC20Bal {
    function balanceOf(address) external view returns (uint256);
}

/// A private sell order priced by a Dutch auction. The owner's proof binds every field through
/// `actionHash = intentHash(terms)`. Positions are SealPool position ids (`token | mode << 160`).
/// @param sellPosition Position sold; the proof's `publicOut` is exactly `sellShares` of it.
/// @param sellShares Number of position shares sold. The tokens paid out depend on the position's mode.
/// @param buyPosition Position of the owner's new note (its mode picks idle or Aave).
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

/// An order as submitted by a solver. The owner's proof binds the transaction context
/// `(recipient = this adapter, relayer = 0, fee = 0, actionHash = intentHash(terms),`
/// `memoHash, hint, expiry = terms.expiresAt)`.
/// @param terms The positions, shares to sell, price schedule, expiry, receive precommitment and nonce.
/// @param proof The owner's zero-knowledge proof authorizing the withdrawal of `sellShares` to this adapter.
/// @param pv The proof's 124 public values, including the sell position, shares and context hash (SPEC §2.2).
/// @param memoHash Keccak-256 hash of the off-chain memo, or zero if no memo is bound.
/// @param hint Encrypted hint for recovering the owner's change and identifying the bought note, or zero if omitted.
struct Intent {
    IntentTerms terms;
    bytes proof;
    uint256[124] pv;
    bytes32 memoHash;
    bytes32 hint;
}

/// @title zkSwaps: limit and market orders on SealPool, filled by any solver
/// @notice An intent is a transact proof that withdraws `sellShares` of the sell position to this
/// adapter, bound to the terms. Creating one moves nothing. A fill withdraws the sold tokens to
/// the solver, optionally calls the solver back, then takes the auction's current price in buy
/// tokens from the solver and deposits it to the owner's precommitment. A limit order is an
/// intent with `startAmount == endAmount`. Anyone may fill; nobody can stop fills.
///
/// Fill fee (SPEC §4.9): `feeBps` of the owner's credit, rounded down, in the buy token, added to
/// what the solver pays; the owner's note holds exactly the credit, so a fee change never
/// invalidates an open intent. At most 25 bps; it starts at 0. The pool's manager sets it: a
/// decrease applies at once, an increase after 14 days (`activateFee`, anyone). Fees accrue here
/// per token; anyone may `claimFees`, which pays only the manager.
///
/// Cancellation is post-quantum and needs no signature: the owner spends any input note of the
/// intent's proof in another transaction, which spends its nullifier, so the proof can never
/// run. A fill is final for the same reason. Outside a fill the adapter holds only accrued fees.
contract IntentAdapter {
    /// Domain tag of intent hashes.
    bytes32 public constant INTENT_DOMAIN = keccak256("pq3.intent.dutch");
    /// The fill fee at deployment, in basis points.
    uint16 public constant INITIAL_FEE_BPS = 0;
    /// The highest fill fee: 25 bps (seal-pool-mono SealFeeCaps.MAX_PROTOCOL_FEE_BPS).
    uint16 public constant MAX_FEE_BPS = 25;
    /// Seconds between scheduling a fee increase and the earliest activation.
    uint256 public constant FEE_INCREASE_DELAY = 14 days;
    uint256 private constant BPS = 10_000;

    SealPool public immutable pool;
    /// The pool's manager, read from the pool at deployment: it alone sets the fee and it
    /// receives claimed fees.
    address public immutable POOL_MANAGER;
    /// Fees accrued per buy token (0: ETH) and not yet claimed.
    mapping(address => uint256) public accruedFees;
    /// The fee in force, in basis points of the owner's credit (0 to MAX_FEE_BPS).
    uint16 public feeBps = INITIAL_FEE_BPS;
    /// The scheduled fee; meaningful only while `feeAvailableAt` is nonzero.
    uint16 public pendingFeeBps;
    /// When `pendingFeeBps` may be activated; zero when no increase is scheduled.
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

    /// @param pool_ The pool; its `POOL_MANAGER` becomes this adapter's.
    constructor(SealPool pool_) {
        if (address(pool_).code.length == 0) revert NoCode();
        pool = pool_;
        POOL_MANAGER = pool_.POOL_MANAGER();
    }

    /// Pool payouts of ETH sells, and ETH a solver owes for ETH buys.
    receive() external payable {}

    /// @notice The intent hash: the action hash the owner's proof binds.
    /// `keccak256(abi.encode(INTENT_DOMAIN, chainId, adapter, terms))`.
    function intentHash(IntentTerms calldata terms) public view returns (bytes32) {
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(abi.encode(INTENT_DOMAIN, block.chainid, address(this), terms));
    }

    /// @notice Buy tokens credited to the owner at `time`. Linear decay rounds down in the owner's favour.
    /// If both timestamps coincide, `startAmount` applies through that second and `endAmount` thereafter.
    function amountAt(IntentTerms calldata t, uint256 time) public pure returns (uint256) {
        if (time <= t.auctionStart) return t.startAmount;
        if (time >= t.auctionEnd) return t.endAmount;
        uint256 decay = uint256(t.startAmount - t.endAmount) * (time - t.auctionStart) / (t.auctionEnd - t.auctionStart);
        return t.startAmount - decay;
    }

    /// @notice What a solver pays for `credit` to the owner, and the fee inside it: `feeBps` of
    /// the credit, rounded down, so never more than MAX_FEE_BPS of any credit.
    function owed(uint256 credit) public view returns (uint256 buyAmount, uint256 fee) {
        // credit < 2^128 (an auction amount) and feeBps <= 25: no overflow.
        fee = credit * feeBps / BPS;
        buyAmount = credit + fee;
    }

    /// @notice Read-only admission check for order hubs and solvers: reverts if the intent would
    /// be rejected now (terms, sell slot, ctx, root, nullifiers, buy position, proof). It cannot
    /// see what only moving funds shows (such as Aave liquidity); simulate the fill too.
    /// @return id The intent hash.
    /// @return credit What a fill in this block pays the owner.
    /// @return buyAmount What the solver pays for it: `credit` plus the fee.
    function validate(Intent calldata intent) external view returns (bytes32 id, uint256 credit, uint256 buyAmount) {
        id = _check(intent);
        IntentTerms calldata t = intent.terms;
        uint256[8] memory want =
            pool.transactCtx(address(this), address(0), 0, id, intent.memoHash, intent.hint, t.expiresAt);
        for (uint256 i = 0; i < 8; ++i) {
            if (intent.pv[TransactPV.CTX + i] != want[i]) revert ContextMismatch();
        }
        bytes32 root = TransactPV.root(intent.pv);
        if (!pool.knownRoot(root) && root != pool.currentRoot()) revert UnknownRoot();
        if (
            pool.nullifierSpent(TransactPV.nullifier(intent.pv, 0))
                || pool.nullifierSpent(TransactPV.nullifier(intent.pv, 1))
        ) revert NullifierSpent();
        // Reverts on an unknown or disabled mode, or bits above the mode.
        uint256 buy = t.buyPosition;
        // The token is the low 160 bits; positionId puts them back, so a mismatch is caught.
        // forge-lint: disable-next-line(unsafe-typecast)
        if (pool.positionId(address(uint160(buy)), buy >> 160) != buy || !pool.registered(buy)) {
            revert BadBuyPosition();
        }
        if (!pool.verifier().verify(intent.proof, intent.pv)) revert InvalidProof();
        credit = amountAt(t, block.timestamp);
        (buyAmount,) = owed(credit);
    }

    /// @notice Fill intents atomically; any failure reverts all of them. Each sold position is
    /// paid to the caller first; with non-empty `data` the caller then gets `intentCallback`;
    /// last, each `buyAmount` (credit + fee) is taken from the caller (ERC-20: transferFrom, so
    /// approve the adapter; ETH: from `msg.value` or ETH sent during the callback, the rest
    /// refunded), the fee is kept and the credit deposited to the owner's precommitment.
    /// Opposite intents in one call cross: each side's sold tokens pay the other's buy, and each
    /// side's fee comes out of what the solver supplies for it.
    function fill(
        Intent[] calldata intents,
        bytes calldata data
    ) external payable nonReentrant returns (IntentFill[] memory fills) {
        uint256 count = intents.length;
        if (count == 0) revert EmptyFill();
        fills = new IntentFill[](count);
        for (uint256 i = 0; i < count; ++i) {
            fills[i] = _open(intents[i]);
        }
        if (data.length != 0) IIntentSolver(msg.sender).intentCallback(fills, data);
        for (uint256 i = 0; i < count; ++i) {
            _close(intents[i].terms, fills[i]);
        }
        // ETH left over, less the accrued ETH fees (which stay for `claimFees`).
        uint256 left = address(this).balance - accruedFees[address(0)];
        if (left != 0) _pay(address(0), msg.sender, left);
    }

    // --------------------------------------------------------------------- fee

    /// @notice Set the fill fee (0 to MAX_FEE_BPS bps). Pool manager only. A decrease (or the same
    /// fee) applies now and cancels a scheduled increase; an increase replaces any scheduled one
    /// and waits FEE_INCREASE_DELAY. Non-reentrant, so the fee cannot change inside a fill.
    function setFee(uint16 bps) external nonReentrant {
        if (msg.sender != POOL_MANAGER) revert Unauthorized();
        if (bps > MAX_FEE_BPS) revert FeeAboveMaximum(bps);
        feeAvailableAt = 0;
        if (bps > feeBps) {
            pendingFeeBps = bps;
            // forge-lint: disable-next-line(unsafe-typecast)
            uint64 at = uint64(block.timestamp + FEE_INCREASE_DELAY);
            feeAvailableAt = at;
            emit FeeScheduled(bps, at);
        } else {
            feeBps = bps;
            emit FeeChanged(bps);
        }
    }

    /// @notice Apply the scheduled increase once its delay has elapsed. Anyone may call it.
    function activateFee() external nonReentrant {
        uint64 at = feeAvailableAt;
        if (at == 0) revert NoPendingFee();
        if (block.timestamp < at) revert FeeNotReady(at);
        feeAvailableAt = 0;
        uint16 bps = pendingFeeBps;
        feeBps = bps;
        emit FeeChanged(bps);
    }

    /// @notice Pay every accrued fee in `token` (0: ETH) to POOL_MANAGER. Anyone may call it.
    function claimFees(address token) external nonReentrant returns (uint256 amount) {
        amount = accruedFees[token];
        accruedFees[token] = 0;
        _pay(token, POOL_MANAGER, amount);
        emit FeesClaimed(token, amount);
    }

    /// Terms shape, expiry, and the proof's public sell slot.
    function _check(Intent calldata intent) private view returns (bytes32 id) {
        IntentTerms calldata t = intent.terms;
        id = intentHash(t);
        if (block.timestamp > t.expiresAt) revert IntentExpired(id);
        if (t.sellShares == 0) revert ZeroSellShares();
        if (t.endAmount == 0) revert ZeroFloor();
        if (t.startAmount < t.endAmount) revert RisingAuction();
        if (t.auctionStart > t.auctionEnd) revert AuctionEndsBeforeStart();
        if (t.auctionEnd > t.expiresAt) revert AuctionOutlastsIntent();
        if (t.sellPosition == t.buyPosition) revert SamePosition();
        if (t.receivePrecommitment == bytes32(0)) revert ZeroPrecommitment();
        if (TransactPV.positionId(intent.pv) != t.sellPosition || TransactPV.publicOut(intent.pv) != t.sellShares) {
            revert SellMismatch();
        }
    }

    /// Runs the owner's proof (paying the sold tokens here), forwards them to the caller and
    /// prices the fill at this block.
    function _open(Intent calldata intent) private returns (IntentFill memory f) {
        IntentTerms calldata t = intent.terms;
        f.id = _check(intent);
        f.sellToken = address(uint160(t.sellPosition));
        uint256 held = _balance(f.sellToken);
        pool.transactForAction(intent.proof, intent.pv, address(0), 0, f.id, intent.memoHash, intent.hint, t.expiresAt);
        f.sellAmount = _balance(f.sellToken) - held;
        if (f.sellAmount == 0) revert NothingWithdrawn();
        _pay(f.sellToken, msg.sender, f.sellAmount);
        f.buyToken = address(uint160(t.buyPosition));
        f.credit = amountAt(t, block.timestamp);
        (f.buyAmount,) = owed(f.credit);
    }

    /// Takes `buyAmount` from the caller, keeps the fee and deposits the credit to the owner's
    /// note. The fee was priced in `_open`; it cannot change inside a fill (non-reentrant).
    function _close(IntentTerms calldata t, IntentFill memory f) private {
        uint256 mode = t.buyPosition >> 160;
        uint256 fee = f.buyAmount - f.credit;
        bytes32 cm;
        uint256 shares;
        if (f.buyToken == address(0)) {
            // ETH the caller supplied: the balance less the fees accrued so far.
            uint256 have = address(this).balance - accruedFees[address(0)];
            if (have < f.buyAmount) revert Underpaid(have, f.buyAmount);
            accruedFees[address(0)] += fee;
            (cm, shares) = pool.deposit{value: f.credit}(address(0), f.credit, t.receivePrecommitment, mode, bytes32(0));
        } else {
            uint256 held = IERC20Bal(f.buyToken).balanceOf(address(this));
            _call(f.buyToken, abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), f.buyAmount));
            uint256 received = IERC20Bal(f.buyToken).balanceOf(address(this)) - held;
            if (received != f.buyAmount) revert Underpaid(received, f.buyAmount);
            accruedFees[f.buyToken] += fee;
            _approve(f.buyToken, address(pool), f.credit);
            // The pool pulls exactly `credit`, so the allowance is back to 0.
            (cm, shares) = pool.deposit(f.buyToken, f.credit, t.receivePrecommitment, mode, bytes32(0));
        }
        emit IntentFilled(f.id, msg.sender, t.sellPosition, t.buyPosition, f.sellAmount, f.credit, fee, shares, cm);
    }

    // ---------------------------------------------------------- token calls

    function _balance(address token) private view returns (uint256) {
        return token == address(0) ? address(this).balance : IERC20Bal(token).balanceOf(address(this));
    }

    function _pay(address token, address to, uint256 amount) private {
        if (token == address(0)) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert EthTransferFailed();
        } else {
            _call(token, abi.encodeWithSelector(0xa9059cbb, to, amount));
        }
    }

    /// approve, first resetting to 0 if needed (USDT), as SealPool._approve.
    function _approve(address token, address spender, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0x095ea7b3, spender, amount));
        if (!_tokenCallOk(token, ok, ret)) {
            _call(token, abi.encodeWithSelector(0x095ea7b3, spender, 0));
            _call(token, abi.encodeWithSelector(0x095ea7b3, spender, amount));
        }
    }

    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!_tokenCallOk(token, ok, ret)) revert TokenCallFailed();
    }

    function _tokenCallOk(address token, bool ok, bytes memory ret) private view returns (bool) {
        if (!ok) return false;
        if (ret.length == 0) return token.code.length != 0;
        return ret.length == 32 && abi.decode(ret, (uint256)) == 1;
    }
}
