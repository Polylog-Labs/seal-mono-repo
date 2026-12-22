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

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Position} from "../libraries/Position.sol";
import {TokenCalls} from "../libraries/TokenCalls.sol";
import {ConsolidatePV} from "../verifiers/ConsolidatePV.sol";
import {IAaveV3, IAaveAToken} from "./IAaveV3.sol";
import {IConsolidateVerifier} from "../verifiers/IConsolidateVerifier.sol";
import {ITransactVerifier} from "../verifiers/ITransactVerifier.sol";
import {Poseidon1Zeros} from "../verifiers/generated/Poseidon1Zeros.sol";
import {TransactPV} from "../verifiers/TransactPV.sol";

interface IERC20Min {
    function balanceOf(address) external view returns (uint256);
}

interface IWETH {
    function deposit() external payable;
    function withdraw(uint256) external;
}

/// @title SealPool
/// @notice Shielded notes represent shares of idle or Aave V3 positions.
/// @dev Deposits append commitments to a depth-32 Poseidon tree. Proofs bind spends to this
/// chain, pool and transaction context. The manager can only list positions and set the
/// capped intent fee on the adapter. The pool has no upgrade or pause mechanism.
contract SealPool {
    uint256 public constant TREE_DEPTH = 32;
    uint256 public constant MODE_IDLE = Position.IDLE;
    uint256 public constant MODE_AAVE = Position.AAVE;
    /// Virtual shares make rounding a deposit to zero cost roughly 10^6 times its value in donated aTokens.
    uint256 public constant VIRTUAL_SHARES = 1e6;
    /// The first lane of a note commitment encodes "NOT4" (SPEC §1.1).
    uint256 public constant TAG_NOTE = 0x4e4f5434;
    uint256 private constant ATOKEN_PROBE_GAS = 50_000;
    uint256 private constant ROOT_PATH_BYTES = TREE_DEPTH * 32;
    uint256 private constant MAX_SHARES = type(uint128).max;
    /// Number of slots authenticated by the batch root key (SPEC §B).
    uint256 public constant BATCH_SLOTS = 16;
    /// Every batch proof binds the left-aligned "seal/batch" action hash (SPEC §B.4).
    bytes32 public constant BATCH_TAG = "seal/batch";
    /// A refund proves against a root committed at least this long ago (SPEC §1.7).
    uint256 public constant REFUND_DELAY = 7 days;
    /// ETH gas limit per batch payee. Failed payments become claimable credits.
    uint256 public constant BATCH_PAY_GAS = 50_000;
    /// Gas forwarded to each ERC-20 `transfer` of a batch.
    uint256 public constant BATCH_TOKEN_GAS = 100_000;
    uint256 private constant RAY = 1e27;
    /// Each Aave row can require two reserve withdrawals (SPEC §B.4).
    uint256 public constant BATCH_MAX_AAVE_PAYOUTS = 2;
    /// `BatchSlotSkipped` reasons.
    uint256 public constant SKIP_EXPIRED = 1;
    uint256 public constant SKIP_SPENT = 2;
    uint256 public constant SKIP_AAVE = 3;
    uint256 public constant SKIP_REFUND_EARLY = 4;
    uint256 public constant SKIP_UNKNOWN_ROOT = 5;

    ITransactVerifier public immutable verifier;
    /// Poseidon1KB16 accepts raw compression, permutation and path inputs.
    address public immutable hasher;
    /// Aave V3 Pool, or zero to disable Aave positions.
    IAaveV3 public immutable aavePool;
    /// WETH reserve for native ETH, or zero to disable ETH in Aave.
    IWETH public immutable weth;
    /// Only this BatchSettlement may call `settleVerified`. Zero disables batches.
    address public immutable rootVerifier;
    /// Consolidation verifier, or zero to disable consolidation.
    IConsolidateVerifier public immutable consolidateVerifier;
    /// May list positions and set the IntentAdapter fill fee within its cap (SPEC §4.9).
    address public immutable POOL_MANAGER;

    /// Number of leaves (< 2^32).
    uint256 public nextIndex;
    /// As in the Eth2 deposit contract, each level stores its last complete left subtree.
    bytes32[TREE_DEPTH] public branch;
    /// First commitment time per root. Zero denotes an unknown root. Committed roots never expire.
    /// Pending-note refunds wait REFUND_DELAY from this timestamp (SPEC §1.7).
    mapping(bytes32 => uint256) public rootTime;
    mapping(bytes32 => bool) public nullifierSpent;
    /// Shares outstanding per position (a note's value is a number of these).
    mapping(uint256 => uint256) public totalShares;
    /// Verified aToken for each reserve, cached when the position is listed.
    mapping(address => address) public aTokenOf;
    /// ETH payouts whose push failed, claimable by the payee or pushed to it by anyone (`claimFor`).
    mapping(address => uint256) public pending;
    /// Listing is permanent so existing notes remain spendable and withdrawable.
    mapping(uint256 => bool) public registered;
    bool private transient locked;

    /// Proof-bound side data for one batch row. The action hash is always BATCH_TAG.
    struct BatchSlot {
        address recipient;
        address relayer;
        uint256 fee;
        bytes32 memoHash;
        bytes32 hint;
        uint256 expiry;
    }

    struct Spend {
        bytes32 firstNullifier;
        bytes32 secondNullifier;
        uint256 shares;
        uint256 positionId;
    }

    /// In-memory counters and the current group of unpaid batch fees.
    struct BatchState {
        uint256 settled;
        uint256 aavePayouts;
        address feeRecipient;
        address feeToken;
        uint256 feeDue;
    }

    event PositionRegistered(uint256 indexed positionId, address indexed token, uint256 mode);
    event Deposit(
        uint256 indexed positionId,
        bytes32 indexed commitment,
        uint256 index,
        uint256 amount,
        uint256 shares,
        bytes32 hint
    );
    event RootCommitted(bytes32 indexed root, uint256 leaves);
    /// The three notes starting at firstIndex are payment, change and the private fee, in order (SPEC §2.1).
    event Transact(
        bytes32 indexed nf0,
        bytes32 indexed nf1,
        bytes32 cm0,
        bytes32 cm1,
        bytes32 cm2,
        uint256 firstIndex,
        bytes32 memoHash,
        bytes32 hint
    );
    event Payout(
        uint256 indexed positionId, uint256 shares, uint256 assets, address recipient, address relayer, uint256 fee
    );
    event PayoutDeferred(address indexed payee, uint256 amount);
    event Claimed(address indexed payee, uint256 amount);
    /// Eight nullifiers spent (real and dummy inputs alike) and one note appended at `index`.
    event Consolidate(bytes32[8] nf, bytes32 cm, uint256 index, bytes32 memoHash, bytes32 hint);
    event BatchSubmitted(bytes32 indexed digest, uint256 settled, uint256 skipped);
    /// A skipped row consumes no inputs, appends no notes and earns no fee.
    event BatchSlotSkipped(uint256 indexed slot, uint256 reason);

    error Reentrancy();
    error NoCode();
    error HasherSelfTestFailed();
    error HashFailed();
    error BadMode();
    error AaveDisabled();
    error NoAaveReserve();
    error ZeroAmount();
    error WrongValue();
    error AmountTooLarge();
    error ZeroShares();
    error ZeroPrecommitment();
    error NonCanonicalPrecommitment();
    error InexactTransfer();
    error TokenCallFailed();
    error TreeFull();
    error Expired();
    error ActionUnsupported();
    error ActionRequired();
    error ContextMismatch();
    error UnknownRoot();
    error ScopeMismatch();
    error RefundTooEarly();
    error DuplicateNullifier();
    error AlreadySpent();
    error InvalidProof();
    error PublicAssetWithoutOutput();
    error FeeTooHigh();
    error ZeroRecipient();
    error SharesExceedSupply();
    error NothingToClaim();
    error TransferFailed();
    error ConsolidateDisabled();
    error BatchContextMismatch(uint256 slot);
    error BatchDuplicateNullifier(uint256 slot);
    error TooManyAavePayouts();
    /// A redemption returning zero assets must leave the note spendable (SPEC §1.3).
    error AaveRedeemsZero();
    error InvalidAavePayee();
    error OnlySelf();
    error ZeroManager();
    error NotPoolManager(address caller);
    error AlreadyRegistered();
    error BadToken();
    error PositionNotRegistered();

    modifier nonReentrant() {
        if (locked) revert Reentrancy();
        locked = true;
        _;
        locked = false;
    }

    /// @param verifier_ Verifier for individual spends.
    /// @param hasher_ Poseidon1KB16 hasher.
    /// @param aavePool_ Aave V3 Pool, or zero to disable Aave positions.
    /// @param weth_ WETH, or zero to disable ETH's Aave position.
    /// @param rootVerifier_ BatchSettlement, the only caller of `settleVerified`, or zero.
    /// @param consolidateVerifier_ ConsolidateVerifierP100T, or zero to disable consolidation.
    /// @param poolManager_ Nonzero manager address (SPEC §4.9).
    constructor(
        ITransactVerifier verifier_,
        // The empty-subtree self-test below rejects a missing or incorrect hasher.
        // forge-lint: disable-next-line
        address hasher_,
        IAaveV3 aavePool_,
        IWETH weth_,
        // Zero disables batches. A configured verifier must have code.
        // forge-lint: disable-next-line
        address rootVerifier_,
        IConsolidateVerifier consolidateVerifier_,
        address poolManager_
    ) {
        if (poolManager_ == address(0)) {
            revert ZeroManager();
        }
        POOL_MANAGER = poolManager_;
        if (address(consolidateVerifier_) != address(0) && address(consolidateVerifier_).code.length == 0) {
            revert NoCode();
        }
        consolidateVerifier = consolidateVerifier_;
        if (address(verifier_).code.length == 0) revert NoCode();
        if (rootVerifier_ != address(0) && rootVerifier_.code.length == 0) {
            revert NoCode();
        }
        rootVerifier = rootVerifier_;
        if (address(aavePool_) != address(0) && address(aavePool_).code.length == 0) {
            revert NoCode();
        }
        if (address(weth_) != address(0) && address(weth_).code.length == 0) revert NoCode();
        verifier = verifier_;
        hasher = hasher_;
        aavePool = aavePool_;
        weth = weth_;
        // The supplied hasher must reconstruct the first empty subtree.
        (bool success, bytes memory result) =
            hasher_.staticcall(abi.encode(Poseidon1Zeros.zero(0), Poseidon1Zeros.zero(0)));
        if (!success || result.length != 32 || abi.decode(result, (bytes32)) != Poseidon1Zeros.zero(1)) {
            revert HasherSelfTestFailed();
        }
        rootTime[Poseidon1Zeros.zero(TREE_DEPTH)] = block.timestamp;
    }

    // --- Positions ---

    /// @notice Permanently list a position for deposits. Only the pool manager may list.
    /// @dev An idle aToken would count the same balance as its underlying Aave position.
    function registerPosition(address token, uint256 mode) external nonReentrant returns (uint256 id) {
        if (msg.sender != POOL_MANAGER) revert NotPoolManager(msg.sender);
        id = positionId(token, mode);
        if (registered[id]) revert AlreadyRegistered();
        if (token != address(0) && (token.code.length == 0 || token == address(this) || _isAToken(token))) {
            revert BadToken();
        }
        if (mode == MODE_AAVE) _aToken(_reserve(token));
        registered[id] = true;
        emit PositionRegistered(id, token, mode);
    }

    /// Only a single ABI address is a valid POOL() response. Bound both the call and the copy.
    function _isAToken(address token) private view returns (bool) {
        if (address(aavePool) == address(0)) return false;
        bytes4 selector = IAaveAToken.POOL.selector;
        bytes memory result = new bytes(32);
        bool valid;
        assembly ("memory-safe") {
            mstore(0, selector)
            valid := staticcall(ATOKEN_PROBE_GAS, token, 0, 4, add(result, 32), 32)
            valid := and(valid, eq(returndatasize(), 32))
        }
        return valid && abi.decode(result, (address)) == address(aavePool);
    }

    /// @notice Encode an enabled mode and token. Registration is checked separately.
    function positionId(address token, uint256 mode) public view returns (uint256) {
        if (mode > MODE_AAVE) revert BadMode();
        if (mode == MODE_AAVE) {
            if (address(aavePool) == address(0)) revert AaveDisabled();
            // Native ETH uses aWETH. Listing WETH here would count the same balance twice.
            if (token == address(0) ? address(weth) == address(0) : token == address(weth)) {
                revert BadMode();
            }
        }
        return Position.encode(token, mode);
    }

    // --- Deposits ---

    /// @notice Deposit ETH (token zero) or exact-transfer ERC-20s into a registered position.
    /// @dev Idle shares equal the deposited amount. Aave shares use the pre-supply exchange rate.
    /// @param pre Owner-hiding precommitment of eight canonical limbs (SPEC §1.4).
    function deposit(
        address token,
        uint256 amount,
        bytes32 pre,
        uint256 mode,
        bytes32 hint
    ) external payable nonReentrant returns (bytes32 cm, uint256 shares) {
        if (amount == 0) revert ZeroAmount();
        if (amount > MAX_SHARES) revert AmountTooLarge();
        if (pre == bytes32(0)) revert ZeroPrecommitment();
        if (!TransactPV.isCanonicalDigest(pre)) revert NonCanonicalPrecommitment();
        uint256 id = positionId(token, mode);
        if (!registered[id]) revert PositionNotRegistered();
        if (token == address(0)) {
            if (msg.value != amount) revert WrongValue();
            shares = mode == MODE_IDLE ? amount : _depositAave(id, token, amount);
        } else {
            if (msg.value != 0) revert WrongValue();
            shares = mode == MODE_IDLE ? _depositIdle(token, amount) : _depositAave(id, token, amount);
        }

        totalShares[id] += shares;
        cm = _noteCommitment(id, shares, pre);
        uint256 index = _insert(cm);
        // The deposit lock covers minting and the event records the final leaf index.
        // forge-lint: disable-next-line
        emit Deposit(id, cm, index, amount, shares, hint);
    }

    /// Native ETH positions supply WETH to Aave.
    function _reserve(address token) private view returns (address) {
        return token == address(0) ? address(weth) : token;
    }

    function _depositIdle(address token, uint256 amount) private returns (uint256) {
        _pullExact(token, amount);
        return amount;
    }

    /// Price shares before supply. The virtual shares and one virtual asset bound the effect
    /// of donations. Integer division rounds down in favor of existing holders.
    function _depositAave(uint256 id, address token, uint256 amount) private returns (uint256 shares) {
        address reserve = _reserve(token);
        address aToken = _aToken(reserve);
        shares = amount * (totalShares[id] + VIRTUAL_SHARES) / (IERC20Min(aToken).balanceOf(address(this)) + 1);
        if (shares == 0) revert ZeroShares();
        if (shares > MAX_SHARES) revert AmountTooLarge();
        uint256 idleBefore;
        if (token == address(0)) {
            idleBefore = IERC20Min(reserve).balanceOf(address(this));
            weth.deposit{value: amount}();
        } else {
            idleBefore = _pullExact(token, amount);
        }
        // Limit Aave's allowance to this supply. Idle balances must remain intact.
        if (!TokenCalls.approve(reserve, address(aavePool), amount)) revert TokenCallFailed();
        // The deposit lock spans supply, balance verification and share issuance.
        // forge-lint: disable-next-line
        aavePool.supply(reserve, amount, address(this), 0);
        // forge-lint: disable-next-line
        if (IERC20Min(reserve).balanceOf(address(this)) != idleBefore) revert InexactTransfer();
    }

    /// Verify the reserve and pool bindings before caching an aToken.
    function _aToken(address token) private returns (address aToken) {
        aToken = aTokenOf[token];
        if (aToken != address(0)) return aToken;
        aToken = aavePool.getReserveData(token).aTokenAddress;
        if (
            aToken.code.length == 0 || IAaveAToken(aToken).UNDERLYING_ASSET_ADDRESS() != token
                || IAaveAToken(aToken).POOL() != address(aavePool)
        ) revert NoAaveReserve();
        aTokenOf[token] = aToken;
    }

    function _pullExact(address token, uint256 amount) private returns (uint256 balanceBefore) {
        balanceBefore = IERC20Min(token).balanceOf(address(this));
        if (!TokenCalls.transferFrom(token, msg.sender, address(this), amount)) revert TokenCallFailed();
        // Issue shares only for the exact amount received.
        // forge-lint: disable-next-line
        if (IERC20Min(token).balanceOf(address(this)) - balanceBefore != amount) revert InexactTransfer();
    }

    // --- Commitment tree ---

    /// @notice Whether the pool has recorded a root for proof verification.
    function knownRoot(bytes32 root) public view returns (bool) {
        return rootTime[root] != 0;
    }

    /// Merge completed subtrees and store the first unmatched left child in the frontier.
    function _insert(bytes32 leaf) private returns (uint256 index) {
        index = nextIndex;
        // An insertion cannot be skipped once its spend has been recorded.
        // forge-lint: disable-next-line
        if (index >= 2 ** TREE_DEPTH - 1) revert TreeFull();
        bytes32 node = leaf;
        uint256 size = index + 1;
        for (uint256 level; level < TREE_DEPTH; ++level) {
            if (size & 1 == 1) {
                branch[level] = node;
                break;
            }
            node = _compress(branch[level], node);
            size >>= 1;
        }
        nextIndex = index + 1;
    }

    /// @notice Compute the current root without committing it.
    function currentRoot() public view returns (bytes32 root) {
        uint256 count = nextIndex;
        bytes memory zeros = Poseidon1Zeros.ZEROS;
        // The path hasher takes an empty leaf, its index and one sibling per level.
        bytes memory input = new bytes(64 + ROOT_PATH_BYTES);
        assembly ("memory-safe") {
            let path := add(input, 32)
            mstore(path, 0)
            mstore(add(path, 32), count)
            for { let level := 0 } lt(level, TREE_DEPTH) { level := add(level, 1) } {
                let sibling := mload(add(add(zeros, 32), shl(5, level)))
                if and(shr(level, count), 1) { sibling := sload(add(branch.slot, level)) }
                mstore(add(path, add(64, shl(5, level))), sibling)
            }
        }
        (bool success, bytes memory nodes) = hasher.staticcall(input);
        if (!success || nodes.length != ROOT_PATH_BYTES) revert HashFailed();
        assembly ("memory-safe") {
            root := mload(add(nodes, mul(32, TREE_DEPTH)))
        }
    }

    /// @notice Record the current root so that proofs against it are accepted.
    function commitRoot() public returns (bytes32 root) {
        root = currentRoot();
        if (rootTime[root] == 0) {
            rootTime[root] = block.timestamp;
            emit RootCommitted(root, nextIndex);
        }
    }

    // --- Individual spends ---

    /// @notice Spend two notes, append payment, change and fee notes, and pay any public output.
    /// @dev A zero relayer directs the public fee to the submitter. Refunds require a root
    /// committed at least REFUND_DELAY ago.
    function transact(
        bytes calldata proof,
        uint256[76] calldata pv,
        address recipient,
        address relayer,
        uint256 fee,
        bytes32 actionHash,
        bytes32 memoHash,
        bytes32 hint,
        uint256 expiry
    ) external nonReentrant {
        if (actionHash != bytes32(0)) revert ActionUnsupported();
        _transact(proof, pv, TransactPV.Ctx(recipient, relayer, fee, actionHash, memoHash, hint, expiry));
    }

    /// @notice Execute a spend bound to the calling adapter and a nonzero action hash.
    /// @dev Binding the caller as recipient restricts execution to the adapter named in the proof.
    function transactForAction(
        bytes calldata proof,
        uint256[76] calldata pv,
        address relayer,
        uint256 fee,
        bytes32 actionHash,
        bytes32 memoHash,
        bytes32 hint,
        uint256 expiry
    ) external nonReentrant {
        if (actionHash == bytes32(0)) revert ActionRequired();
        _transact(proof, pv, TransactPV.Ctx(msg.sender, relayer, fee, actionHash, memoHash, hint, expiry));
    }

    function _transact(bytes calldata proof, uint256[76] calldata values, TransactPV.Ctx memory context) private {
        _validateTransactContext(values, context);
        Spend memory spend = _validateSpend(values, context.fee);
        if (!verifier.verify(proof, values)) revert InvalidProof();

        _recordSpend(values, spend, context.memoHash, context.hint);
        if (spend.shares != 0) {
            address relayer = context.relayer == address(0) ? msg.sender : context.relayer;
            _payout(spend.positionId, spend.shares, context.recipient, relayer, context.fee);
        }
    }

    function _validateTransactContext(uint256[76] calldata values, TransactPV.Ctx memory context) private {
        // The proof binds the last permitted block time.
        // forge-lint: disable-next-line
        if (block.timestamp > context.expiry) revert Expired();
        TransactPV.checkCanonical(values);
        if (!TransactPV.ctxMatches(values, address(this), context)) revert ContextMismatch();
        if (!TransactPV.scopeMatches(values, address(this))) revert ScopeMismatch();

        bytes32 root = TransactPV.root(values);
        _requireKnownOrCurrentRoot(root);
        // The refund delay starts at the on-chain root timestamp.
        // forge-lint: disable-next-line
        if (TransactPV.refund(values) && rootTime[root] + REFUND_DELAY > block.timestamp) revert RefundTooEarly();
    }

    function _validateSpend(uint256[76] calldata values, uint256 fee) private view returns (Spend memory spend) {
        (spend.firstNullifier, spend.secondNullifier) = _readNullifiers(values);
        if (spend.firstNullifier == spend.secondNullifier) revert DuplicateNullifier();
        if (_alreadySpent(spend)) revert AlreadySpent();
        spend.shares = TransactPV.publicOut(values);
        spend.positionId = TransactPV.positionId(values);
        if (spend.shares == 0) _validatePrivateOutput(spend.positionId, fee);
    }

    /// Individual spends and consolidations may commit the current tree on demand.
    /// A root committed here starts its refund delay in this block.
    function _requireKnownOrCurrentRoot(bytes32 root) private {
        if (rootTime[root] == 0 && root != commitRoot()) revert UnknownRoot();
    }

    // --- Shared spend accounting ---

    function _readNullifiers(uint256[76] calldata values) private pure returns (bytes32, bytes32) {
        return (TransactPV.nullifier(values, 0), TransactPV.nullifier(values, 1));
    }

    function _alreadySpent(Spend memory spend) private view returns (bool) {
        return nullifierSpent[spend.firstNullifier] || nullifierSpent[spend.secondNullifier];
    }

    // A private row carrying a public asset or fee invalidates the batch.
    function _validatePrivateOutput(uint256 id, uint256 fee) private pure {
        // forge-lint: disable-next-line
        if (id != 0) revert PublicAssetWithoutOutput();
        // forge-lint: disable-next-line
        if (fee != 0) revert FeeTooHigh();
    }

    /// Both paths consume the inputs before inserting the three leaves in proof order.
    function _recordSpend(uint256[76] calldata values, Spend memory spend, bytes32 memoHash, bytes32 hint) private {
        nullifierSpent[spend.firstNullifier] = true;
        nullifierSpent[spend.secondNullifier] = true;

        bytes32 payment = TransactPV.commitment(values, 0);
        uint256 firstIndex = _insert(payment);
        bytes32 change = TransactPV.commitment(values, 1);
        _insert(change);
        bytes32 feeNote = TransactPV.commitment(values, 2);
        _insert(feeNote);
        // The pool lock spans nullifier consumption, insertion and the resulting leaf indices.
        // forge-lint: disable-next-line
        emit Transact(spend.firstNullifier, spend.secondNullifier, payment, change, feeNote, firstIndex, memoHash, hint);
    }

    // --- Consolidation ---

    /// @notice Merge up to eight notes of one owner and position into a single private note.
    /// @dev Real and dummy inputs consume nullifiers identically to hide the input count.
    function consolidate(
        bytes calldata proof,
        uint256[93] calldata pv,
        address relayer,
        bytes32 memoHash,
        bytes32 hint,
        uint256 expiry
    ) external nonReentrant {
        if (address(consolidateVerifier) == address(0)) revert ConsolidateDisabled();
        _validateConsolidationContext(pv, relayer, memoHash, hint, expiry);
        bytes32[8] memory nullifiers = _spendConsolidationInputs(pv);
        if (!consolidateVerifier.verify(proof, pv)) revert InvalidProof();

        bytes32 commitment = ConsolidatePV.commitment(pv);
        uint256 index = _insert(commitment);
        emit Consolidate(nullifiers, commitment, index, memoHash, hint);
    }

    function _validateConsolidationContext(
        uint256[93] calldata values,
        address relayer,
        bytes32 memoHash,
        bytes32 hint,
        uint256 expiry
    ) private {
        // The consolidation proof binds this inclusive deadline.
        // forge-lint: disable-next-line
        if (block.timestamp > expiry) revert Expired();
        ConsolidatePV.checkCanonical(values);
        if (!ConsolidatePV.ctxMatches(values, address(this), relayer, memoHash, hint, expiry)) {
            revert ContextMismatch();
        }
        if (!ConsolidatePV.scopeMatches(values, address(this))) revert ScopeMismatch();
        _requireKnownOrCurrentRoot(ConsolidatePV.root(values));
    }

    /// Mark each input immediately so duplicates also revert as AlreadySpent.
    /// A failed proof rolls back all eight writes.
    function _spendConsolidationInputs(uint256[93] calldata values) private returns (bytes32[8] memory nullifiers) {
        for (uint256 i; i < ConsolidatePV.N_IN; ++i) {
            bytes32 nullifier = ConsolidatePV.nullifier(values, i);
            nullifiers[i] = nullifier;
            // forge-lint: disable-next-line
            if (nullifierSpent[nullifier]) revert AlreadySpent();
            nullifierSpent[nullifier] = true;
        }
    }

    // --- Batch settlement ---

    /// @notice Settle up to 16 rows authenticated by the batch verifier, in statement order.
    /// @dev Invalid calldata reverts the batch. State conflicts and failed Aave redemptions
    /// skip only the affected row, which consumes no inputs and earns no fee (SPEC §B.4).
    function settleVerified(
        bytes32 digest,
        uint256[76][] calldata rows,
        BatchSlot[] calldata slots
    ) external nonReentrant {
        if (msg.sender != rootVerifier) revert InvalidProof();
        uint256 count = slots.length;
        if (count == 0 || count > BATCH_SLOTS || count != rows.length) revert InvalidProof();

        BatchState memory batch;
        for (uint256 index; index < count; ++index) {
            uint256[76] calldata row = rows[index];
            BatchSlot calldata slot = slots[index];
            Spend memory spend = _validateBatchSlot(row, slot, index, batch);
            uint256 reason = _settleBatchSlot(row, slot, spend, batch);
            // Report each result in statement order under the settlement lock.
            // forge-lint: disable-next-line
            if (reason != 0) emit BatchSlotSkipped(index, reason);
        }
        _batchPay(batch.feeToken, batch.feeRecipient, batch.feeDue);
        // The settlement lock stays held through the last fee payment and this summary.
        // forge-lint: disable-next-line
        emit BatchSubmitted(digest, batch.settled, count - batch.settled);
    }

    /// Validate the proof binding and payout terms before considering any skip reason.
    // Malformed rows invalidate the statement. Only the state conflicts below are skippable.
    function _validateBatchSlot(
        uint256[76] calldata values,
        BatchSlot calldata slot,
        uint256 index,
        BatchState memory batch
    ) private view returns (Spend memory spend) {
        address relayer = slot.relayer;
        uint256 fee = slot.fee;
        TransactPV.Ctx memory context =
            TransactPV.Ctx(slot.recipient, relayer, fee, BATCH_TAG, slot.memoHash, slot.hint, slot.expiry);
        if (!TransactPV.ctxMatches(values, address(this), context) || !TransactPV.scopeMatches(values, address(this))) {
            // forge-lint: disable-next-line
            revert BatchContextMismatch(index);
        }

        (spend.firstNullifier, spend.secondNullifier) = _readNullifiers(values);
        // forge-lint: disable-next-line
        if (spend.firstNullifier == spend.secondNullifier) revert BatchDuplicateNullifier(index);
        spend.shares = TransactPV.publicOut(values);
        spend.positionId = TransactPV.positionId(values);

        // Batches require a named relayer for fees. Only idle payouts can omit a recipient for a fee-only row.
        // forge-lint: disable-next-line
        if (fee != 0 && relayer == address(0)) revert ZeroRecipient();
        if (spend.shares == 0) {
            _validatePrivateOutput(spend.positionId, fee);
        } else if (Position.mode(spend.positionId) == MODE_IDLE) {
            _validatePayout(spend.shares, fee, slot.recipient);
        } else if (Position.mode(spend.positionId) == MODE_AAVE && address(aavePool) != address(0)) {
            // forge-lint: disable-next-line
            if (slot.recipient == address(0)) revert ZeroRecipient();
            // Count even skipped rows. The bound applies to the submitted statement.
            // forge-lint: disable-next-line
            if (++batch.aavePayouts > BATCH_MAX_AAVE_PAYOUTS) revert TooManyAavePayouts();
        } else {
            // forge-lint: disable-next-line
            revert BadMode();
        }
    }

    /// Batches never commit a root. The first matching reason determines the skip event.
    // Use the same expiry and seven-day refund boundaries as an individual spend.
    function _batchSkipReason(
        uint256[76] calldata values,
        uint256 expiry,
        Spend memory spend
    ) private view returns (uint256) {
        uint256 committedAt = rootTime[TransactPV.root(values)];
        if (committedAt == 0) return SKIP_UNKNOWN_ROOT;
        // forge-lint: disable-next-line
        if (block.timestamp > expiry) return SKIP_EXPIRED;
        if (_alreadySpent(spend)) return SKIP_SPENT;
        // forge-lint: disable-next-line
        if (TransactPV.refund(values) && committedAt + REFUND_DELAY > block.timestamp) return SKIP_REFUND_EARLY;
        return 0;
    }

    function _settleBatchSlot(
        uint256[76] calldata values,
        BatchSlot calldata slot,
        Spend memory spend,
        BatchState memory batch
    ) private returns (uint256) {
        uint256 reason = _batchSkipReason(values, slot.expiry, spend);
        if (reason != 0) return reason;

        // Redeem before recording the spend so a failed Aave row leaves both inputs usable.
        uint256 assets = 0;
        if (spend.shares != 0) {
            bool redeemed;
            (redeemed, assets) = _batchRedeem(spend.positionId, spend.shares, slot);
            if (!redeemed) return SKIP_AAVE;
        }
        _recordSpend(values, spend, slot.memoHash, slot.hint);
        ++batch.settled;
        if (spend.shares != 0) _payBatchOutput(spend, assets, slot, batch);
        return 0;
    }

    function _payBatchOutput(
        Spend memory spend,
        uint256 assets,
        BatchSlot calldata slot,
        BatchState memory batch
    ) private {
        address token = Position.token(spend.positionId);
        // The amount depends on the completed redemption under the settlement lock.
        // forge-lint: disable-next-line
        emit Payout(spend.positionId, spend.shares, assets, slot.recipient, slot.relayer, slot.fee);
        // ERC-20 reserve withdrawals already delivered both legs within the isolated call.
        if (token != address(0) && Position.mode(spend.positionId) == MODE_AAVE) return;
        _batchPay(token, slot.recipient, assets - slot.fee);
        if (slot.fee != 0) _accumulateFee(batch, token, slot.relayer, slot.fee);
    }

    /// Flush the previous group only when a nonzero fee changes token or relayer.
    function _accumulateFee(BatchState memory batch, address token, address relayer, uint256 fee) private {
        if (relayer != batch.feeRecipient || token != batch.feeToken) {
            _batchPay(batch.feeToken, batch.feeRecipient, batch.feeDue);
            batch.feeRecipient = relayer;
            batch.feeToken = token;
            batch.feeDue = 0;
        }
        batch.feeDue += fee;
    }

    /// Insufficient supply invalidates the whole batch. A reserve failure rolls back only this row.
    function _batchRedeem(uint256 id, uint256 shares, BatchSlot calldata slot) private returns (bool, uint256) {
        uint256 supply = _checkedSupply(id, shares);
        if (Position.mode(id) == MODE_AAVE) {
            // Keep the share burn and both reserve payments in the same rollback scope.
            // forge-lint: disable-next-line
            try this.redeemBatchAave(id, shares, slot) returns (uint256 paid) {
                return (true, paid);
            } catch {
                return (false, 0);
            }
        }
        totalShares[id] = supply - shares;
        return (true, shares);
    }

    /// Bound gas and return data per payee. Failed ETH pushes become claimable credits.
    /// An invalid token result reverts the entire batch.
    function _batchPay(address token, address payee, uint256 amount) private {
        if (amount == 0) return;
        bool success;
        if (token == address(0)) {
            assembly ("memory-safe") {
                success := call(BATCH_PAY_GAS, payee, amount, 0, 0, 0, 0)
            }
            if (!success) _deferPayout(payee, amount);
            return;
        }
        bytes4 selector = IERC20.transfer.selector;
        assembly ("memory-safe") {
            let input := mload(0x40)
            mstore(input, selector)
            mstore(add(input, 4), payee)
            mstore(add(input, 36), amount)
            mstore(0, 0)
            success := call(BATCH_TOKEN_GAS, token, 0, input, 68, 0, 32)
            // Success with no return data (from a contract) or exactly one ABI-encoded true.
            switch returndatasize()
            case 0 { success := and(success, gt(extcodesize(token), 0)) }
            case 32 { success := and(success, eq(mload(0), 1)) }
            default { success := 0 }
        }
        // A failed token payout must roll back the whole batch, including its spends.
        // forge-lint: disable-next-line
        if (!success) revert TokenCallFailed();
    }

    // --- Payouts ---

    function _checkedSupply(uint256 id, uint256 shares) private view returns (uint256 supply) {
        supply = totalShares[id];
        // Burning more shares than exist must abort the settlement.
        // forge-lint: disable-next-line
        if (shares > supply) revert SharesExceedSupply();
    }

    // Invalid payout terms invalidate the row before any spend is recorded.
    function _validatePayout(uint256 assets, uint256 fee, address recipient) private pure {
        // forge-lint: disable-next-line
        if (fee > assets) revert FeeTooHigh();
        // forge-lint: disable-next-line
        if (assets > fee && recipient == address(0)) revert ZeroRecipient();
    }

    /// Burn shares and deliver a public payout. ERC-20 Aave legs never enter the idle balance.
    function _payout(uint256 id, uint256 shares, address recipient, address relayer, uint256 fee) private {
        uint256 supply = _checkedSupply(id, shares);
        address token = Position.token(id);
        uint256 mode = Position.mode(id);
        uint256 assets;
        if (mode == MODE_IDLE) {
            assets = shares;
            _validatePayout(assets, fee, recipient);
            totalShares[id] = supply - shares;
        } else if (mode == MODE_AAVE && address(aavePool) != address(0)) {
            assets = _redeemAave(id, shares, supply, recipient, relayer, fee);
        } else {
            revert BadMode();
        }
        // The lock remains held while recording the actual redemption and delivering the payout.
        // forge-lint: disable-next-line
        emit Payout(id, shares, assets, recipient, relayer, fee);
        if (token == address(0)) {
            _payEth(recipient, assets - fee);
            _payEth(relayer, fee);
        } else if (mode == MODE_IDLE) {
            _payToken(token, recipient, assets - fee);
            _payToken(token, relayer, fee);
        }
    }

    /// Maximum gross payout with the same scaled debit as a single withdrawal. Aave rounds
    /// each burn up. Reserve the fee's scaled units first, then floor the remaining capacity.
    /// Never increase the original quote or convert a positive net payout to a fee-only burn.
    function _splitAssets(address token, uint256 assets, uint256 fee) private view returns (uint256) {
        uint256 index = aavePool.getReserveNormalizedIncome(token);
        uint256 budget = (assets * RAY + index - 1) / index;
        uint256 feeUnits = (fee * RAY + index - 1) / index;
        uint256 net = (budget - feeUnits) * index / RAY;
        if (net == 0) revert AaveRedeemsZero();
        return net < assets - fee ? net + fee : assets;
    }

    /// Check the actual beneficiary of each leg, including the pool for the WETH unwrap.
    function _withdrawExact(address reserve, address payee, uint256 amount) private {
        uint256 balanceBefore = IERC20Min(reserve).balanceOf(payee);
        // The pool lock covers the withdrawal and both beneficiary balance reads.
        // forge-lint: disable-next-line
        uint256 withdrawn = aavePool.withdraw(reserve, amount, payee);
        uint256 balanceAfter = IERC20Min(reserve).balanceOf(payee);
        if (withdrawn != amount || balanceAfter < balanceBefore || balanceAfter - balanceBefore != amount) {
            revert InexactTransfer();
        }
    }

    function _validateReservePayee(address token, address payee) private view {
        if (payee == address(0)) revert ZeroRecipient();
        if (payee == address(this) || payee == aTokenOf[token]) revert InvalidAavePayee();
    }

    /// One gross quote at the pre-burn rate. Aave accrues once per block. With distinct payees
    /// a second withdrawal uses the same liquidity index as the first.
    function _redeemAave(
        uint256 id,
        uint256 shares,
        uint256 supply,
        address recipient,
        address relayer,
        uint256 fee
    ) private returns (uint256 assets) {
        address token = Position.token(id);
        assets = _aaveQuote(token, shares, supply);
        if (assets == 0) revert AaveRedeemsZero();
        _validatePayout(assets, fee, recipient);
        if (token != address(0)) {
            if (recipient == relayer) {
                // One reserve withdrawal pays both legs. Keep the original fee in the caller's event.
                fee = 0;
            } else if (fee != 0 && assets > fee) {
                assets = _splitAssets(token, assets, fee);
            }
            if (assets > fee) _validateReservePayee(token, recipient);
            if (fee != 0) _validateReservePayee(token, relayer);
        }

        // The quote uses the old supply. Any delivery failure also reverts this burn.
        totalShares[id] = supply - shares;
        if (token == address(0)) {
            _withdrawExact(address(weth), address(this), assets);
            // The locked pool accepts the unwrap only from its configured WETH.
            // forge-lint: disable-next-line
            weth.withdraw(assets);
        } else {
            if (assets > fee) _withdrawExact(token, recipient, assets - fee);
            if (fee != 0) _withdrawExact(token, relayer, fee);
        }
    }

    /// Isolates both legs of one Aave row. Only the pool can call this while settling.
    /// Reverting unwinds both payments before the caller skips the row.
    function redeemBatchAave(uint256 id, uint256 shares, BatchSlot calldata slot) external returns (uint256) {
        if (msg.sender != address(this) || !locked) revert OnlySelf();
        return _redeemAave(id, shares, totalShares[id], slot.recipient, slot.relayer, slot.fee);
    }

    /// Individual ETH payouts forward available gas. A rejection defers payment without undoing the spend.
    function _payEth(address payee, uint256 amount) private {
        if (amount == 0) return;
        // The spend binds the payee and fee. Shares are burned and the lock remains held during delivery.
        // forge-lint: disable-next-line
        (bool success,) = payee.call{value: amount}("");
        if (!success) _deferPayout(payee, amount);
    }

    function _deferPayout(address payee, uint256 amount) private {
        pending[payee] += amount;
        // The pending credit exists only after a failed send, still under the pool lock.
        // forge-lint: disable-next-line
        emit PayoutDeferred(payee, amount);
    }

    function _payToken(address token, address to, uint256 amount) private {
        if (amount == 0) return;
        if (!TokenCalls.transfer(token, to, amount)) revert TokenCallFailed();
    }

    /// Only WETH sends ETH outside `deposit` (unwrapping an Aave payout).
    receive() external payable {
        if (msg.sender != address(weth)) revert WrongValue();
    }

    /// @notice Withdraw all deferred ETH payments owed to the caller.
    function claim() external nonReentrant {
        uint256 amount = pending[msg.sender];
        if (amount == 0) revert NothingToClaim();
        pending[msg.sender] = 0;
        // The credit is cleared before the call and the lock stays held until the claim completes.
        // forge-lint: disable-next-line
        (bool success,) = msg.sender.call{value: amount}("");
        if (!success) revert TransferFailed();
        // Record only successful payments, before releasing the claim lock.
        // forge-lint: disable-next-line
        emit Claimed(msg.sender, amount);
    }

    /// @notice Push all deferred ETH payments owed to `payee` to it, forwarding all gas. Anyone may
    /// call this for a payee that cannot call `claim` itself. Only `payee` is paid; if it rejects the
    /// payment, the call reverts and the credit stays.
    function claimFor(
        // No zero-address check: only `payee`'s own credit is paid, and only to `payee`.
        // forge-lint: disable-next-line
        address payee
    ) external nonReentrant {
        uint256 amount = pending[payee];
        if (amount == 0) revert NothingToClaim();
        pending[payee] = 0;
        // The credit is cleared before the call and the lock stays held until the claim completes.
        // forge-lint: disable-next-line
        (bool success,) = payee.call{value: amount}("");
        if (!success) revert TransferFailed();
        // Record only successful payments, before releasing the claim lock.
        // forge-lint: disable-next-line
        emit Claimed(payee, amount);
    }

    // --- Views ---

    /// @notice Context limbs for a consolidation proof (SPEC §6.2).
    function consolidateCtx(
        address relayer,
        bytes32 memoHash,
        bytes32 hint,
        uint256 expiry
    ) external view returns (uint256[8] memory) {
        return ConsolidatePV.ctx(address(this), relayer, memoHash, hint, expiry);
    }

    /// @notice Context limbs for a transaction proof (SPEC §2.2).
    function transactCtx(
        address recipient,
        address relayer,
        uint256 fee,
        bytes32 actionHash,
        bytes32 memoHash,
        bytes32 hint,
        uint256 expiry
    ) external view returns (uint256[8] memory) {
        return TransactPV.ctx(
            address(this), TransactPV.Ctx(recipient, relayer, fee, actionHash, memoHash, hint, expiry)
        );
    }

    /// @notice Quote deposit shares at the current exchange rate.
    function previewDeposit(address token, uint256 mode, uint256 amount) external view returns (uint256) {
        uint256 id = positionId(token, mode);
        if (mode == MODE_IDLE) return amount;
        address aToken = aTokenOf[_reserve(token)];
        uint256 assets = aToken == address(0) ? 0 : IERC20Min(aToken).balanceOf(address(this));
        return amount * (totalShares[id] + VIRTUAL_SHARES) / (assets + 1);
    }

    function _aaveQuote(address token, uint256 shares, uint256 supply) private view returns (uint256) {
        address aToken = aTokenOf[_reserve(token)];
        if (aToken == address(0)) return 0;
        return shares * (IERC20Min(aToken).balanceOf(address(this)) + 1) / (supply + VIRTUAL_SHARES);
    }

    /// @notice Gross token units before any fee split. See `previewPayout` for two beneficiaries.
    function previewRedeem(uint256 id, uint256 shares) public view returns (uint256) {
        if (Position.mode(id) == MODE_IDLE) return shares;
        return _aaveQuote(Position.token(id), shares, totalShares[id]);
    }

    /// @notice Quote gross assets including the fee, accounting for two Aave withdrawals.
    /// @dev Pass the effective relayer. Direct spends default to the submitter.
    function previewPayout(
        uint256 id,
        uint256 shares,
        address recipient,
        address relayer,
        uint256 fee
    ) external view returns (uint256 assets) {
        assets = previewRedeem(id, shares);
        if (fee > assets) revert FeeTooHigh();
        address token = Position.token(id);
        if (Position.mode(id) == MODE_AAVE && token != address(0) && fee != 0 && assets > fee && recipient != relayer) {
            assets = _splitAssets(token, assets, fee);
        }
    }

    /// @notice Compute `compress(out(TAG_NOTE ‖ pre ‖ asset ‖ 0), shares)` (SPEC §1.4).
    function noteCommitment(uint256 id, uint256 shares, bytes32 pre) external view returns (bytes32) {
        if (!TransactPV.isCanonicalDigest(pre)) revert NonCanonicalPrecommitment();
        if (shares > MAX_SHARES) revert AmountTooLarge();
        return _noteCommitment(id, shares, pre);
    }

    // --- Hashing ---

    /// The first Poseidon block binds the owner and asset. The second binds the shares.
    /// The precommitment is canonical and the share count fits in 128 bits (SPEC §1.4).
    function _noteCommitment(uint256 id, uint256 shares, bytes32 pre) internal view returns (bytes32) {
        uint256[16] memory input;
        input[0] = TAG_NOTE;
        // Lanes 1..8 contain the precommitment, most significant limb first.
        for (uint256 i = 1; i <= TransactPV.DIGEST; ++i) {
            input[i] = uint256(pre) >> 224;
            pre <<= 32;
        }
        // Lanes 9..14 contain the position, least significant limb first.
        for (uint256 i = 9; i < 15; ++i) {
            input[i] = id & TransactPV.ASSET_LIMB_MASK;
            id >>= TransactPV.ASSET_LIMB_BITS;
        }
        // Lane 15 is zero padding.
        return _compress(_permuteNote(input), TransactPV.shareDigest(shares));
    }

    function _permuteNote(uint256[16] memory input) private view returns (bytes32 digest) {
        address poseidon = hasher;
        bytes4 failure = HashFailed.selector;
        assembly ("memory-safe") {
            let output := mload(0x40)
            let success := staticcall(gas(), poseidon, input, 512, output, 512)
            if iszero(and(success, eq(returndatasize(), 512))) {
                mstore(0, failure)
                revert(0, 4)
            }
            // Pack the first eight 32-bit lanes, most significant limb first.
            for { let i := 0 } lt(i, 8) { i := add(i, 1) } {
                digest := or(shl(32, digest), mload(add(output, shl(5, i))))
            }
        }
    }

    function _compress(bytes32 left, bytes32 right) private view returns (bytes32 digest) {
        address poseidon = hasher;
        bytes4 failure = HashFailed.selector;
        assembly ("memory-safe") {
            let input := mload(0x40)
            mstore(input, left)
            mstore(add(input, 32), right)
            let success := staticcall(gas(), poseidon, input, 64, input, 32)
            if iszero(and(success, eq(returndatasize(), 32))) {
                mstore(0, failure)
                // A failed compression cannot yield a partial tree root.
                // forge-lint: disable-next-line
                revert(0, 4)
            }
            digest := mload(input)
        }
    }
}
