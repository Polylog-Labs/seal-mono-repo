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

/// @title SealPool: multi-asset shielded pool with idle and Aave positions
/// @notice Notes hold pool shares of one position, `positionId = token | mode << 160`
/// (ETH is token 0, supplied to Aave as WETH; mode 0 idle, mode 1 Aave V3). Deposits finish the
/// note commitment on chain
/// and append it to a depth-32 Poseidon1-16 tree (eth2 frontier, lazily committed roots;
/// docs/SPEC.md §0.4). A `transact` proof spends two notes (nullifiers), creates two (output
/// commitments), and may take `publicOut` shares out of the pool, paid to a recipient and a
/// relayer. Adapters (intents, RFQ) run proofs bound to an action with `transactForAction`.
/// `settleVerified` settles up to 16 batch proofs aggregated into one root proof, through
/// BatchSettlement.
/// Immutable: no upgrade, no pause. The one privileged role, `POOL_MANAGER`, can only list
/// positions (add-only) and set the intent fill fee within its cap (SPEC §4.9).
/// See docs/SPEC.md.
contract SealPool {
    uint256 public constant TREE_DEPTH = 32;
    uint256 public constant MODE_IDLE = 0;
    uint256 public constant MODE_AAVE = 1;
    /// Virtual shares of an Aave position (10^6, seal's AaveV3Vault decimals offset): a donation
    /// of aTokens must be about 10^6 times a victim's deposit to round it to zero shares.
    uint256 public constant VIRTUAL_SHARES = 1e6;
    /// "NOT4": lane 0 of a note commitment's first block (SPEC §1.1).
    uint256 public constant TAG_NOTE = 0x4e4f5434;
    uint256 private constant P = 2_130_706_433;
    uint256 private constant MAX_SHARES = type(uint128).max;
    /// Rows of a batch: the slot capacity of the batch root key (docs/SPEC.md §B).
    uint256 public constant BATCH_SLOTS = 16;
    /// The actionHash of every batch client proof: "seal/batch", left-aligned (SPEC §B.4).
    bytes32 public constant BATCH_TAG = "seal/batch";
    /// A refund proves against a root committed at least this long ago (SPEC §1.7).
    uint256 public constant REFUND_DELAY = 7 days;
    /// Gas forwarded to each ETH payee of a batch; a payee that needs more is credited for `claim`.
    uint256 public constant BATCH_PAY_GAS = 50_000;
    /// Gas forwarded to each ERC-20 `transfer` of a batch.
    uint256 public constant BATCH_TOKEN_GAS = 100_000;
    uint256 private constant RAY = 1e27;
    /// Aave payout rows per batch. Each makes at most two withdrawals (SPEC §B.4).
    uint256 public constant BATCH_MAX_AAVE_PAYOUTS = 2;
    /// `BatchSlotSkipped` reasons.
    uint256 public constant SKIP_EXPIRED = 1;
    uint256 public constant SKIP_SPENT = 2;
    uint256 public constant SKIP_AAVE = 3;
    uint256 public constant SKIP_REFUND_EARLY = 4;
    uint256 public constant SKIP_UNKNOWN_ROOT = 5;

    ITransactVerifier public immutable verifier;
    /// Poseidon1KB16 (src/p3): compress and permute over raw calldata.
    address public immutable hasher;
    /// The Aave V3 Pool; zero disables mode 1.
    IAaveV3 public immutable aavePool;
    /// WETH, the reserve behind ETH's Aave position; zero disables ETH in mode 1.
    IWETH public immutable weth;
    /// The batch settlement contract (BatchSettlement), the only caller of `settleVerified`;
    /// zero disables batches.
    address public immutable rootVerifier;
    /// The consolidation verifier (ConsolidateVerifierP100T); zero disables `consolidate`.
    IConsolidateVerifier public immutable consolidateVerifier;
    /// The pool manager: lists positions (`registerPosition`, add-only) and sets the
    /// IntentAdapter fill fee. It cannot pause, upgrade, move or recover funds, or charge on
    /// deposits, withdrawals, transfers or conversions (SPEC §4.9).
    address public immutable POOL_MANAGER;

    /// Number of leaves (< 2^32).
    uint256 public nextIndex;
    /// eth2 deposit contract frontier: `branch[l]` is the last complete level-l left subtree.
    bytes32[TREE_DEPTH] public branch;
    /// When each committed root was first committed (0: unknown); roots never expire. A refund
    /// of a pending note waits REFUND_DELAY from its root's time (SPEC §1.7).
    mapping(bytes32 => uint256) public rootTime;
    mapping(bytes32 => bool) public nullifierSpent;
    /// Shares outstanding per position (a note's value is a number of these).
    mapping(uint256 => uint256) public totalShares;
    /// aToken of a token's Aave reserve, cached on the first Aave deposit.
    mapping(address => address) public aTokenOf;
    /// ETH payouts whose push failed, claimable by the payee.
    mapping(address => uint256) public pending;
    /// Positions listed by the manager; deposits accept only these. There is no way to unlist:
    /// notes of every position ever listed stay spendable and withdrawable.
    mapping(uint256 => bool) public registered;
    bool private transient locked;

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
    /// Two nullifiers spent and three notes appended at `firstIndex` .. `firstIndex + 2`:
    /// payment, change and the relayer's private fee note (SPEC §2.1).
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
    /// A batch row that was not settled (`SKIP_*`): nothing was recorded and no fee paid.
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
    /// Positive Aave shares that would redeem for zero assets (SPEC §1.3): the note is kept.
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

    /// @param verifier_ TransactVerifier. @param hasher_ Poseidon1KB16.
    /// @param aavePool_ Aave V3 Pool, or zero to disable Aave positions.
    /// @param weth_ WETH, or zero to disable ETH's Aave position.
    /// @param rootVerifier_ BatchSettlement, the only caller of `settleVerified`, or zero.
    /// @param consolidateVerifier_ ConsolidateVerifierP100T, or zero to disable consolidation.
    /// @param poolManager_ The pool manager (nonzero; SPEC §4.9).
    constructor(
        ITransactVerifier verifier_,
        address hasher_,
        IAaveV3 aavePool_,
        IWETH weth_,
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
        // Guard against a wrong hasher: compress(zero(0), zero(0)) must be zero(1).
        (bool ok, bytes memory out) = hasher_.staticcall(abi.encode(Poseidon1Zeros.zero(0), Poseidon1Zeros.zero(0)));
        if (!ok || out.length != 32 || abi.decode(out, (bytes32)) != Poseidon1Zeros.zero(1)) {
            revert HasherSelfTestFailed();
        }
        rootTime[Poseidon1Zeros.zero(TREE_DEPTH)] = block.timestamp;
    }

    /// @notice Whether `root` was committed: proofs against it are accepted.
    function knownRoot(bytes32 root) public view returns (bool) {
        return rootTime[root] != 0;
    }

    // ----------------------------------------------------------------- positions

    /// @notice List position `(token, mode)` for deposits. Pool manager only, add-only: nothing
    /// unlists a position. ERC-20s must have code and be neither this pool nor an aToken of the
    /// Aave pool (an idle aToken position would share the Aave positions' balance); an Aave
    /// listing checks and caches the reserve's aToken.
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

    /// Whether `token` answers `POOL()` with the Aave pool (a fixed 50k gas probe).
    function _isAToken(address token) private view returns (bool) {
        if (address(aavePool) == address(0)) return false;
        (bool ok, bytes memory ret) = token.staticcall{gas: 50_000}(abi.encodeWithSelector(IAaveAToken.POOL.selector));
        return ok && ret.length == 32 && abi.decode(ret, (address)) == address(aavePool);
    }

    // ------------------------------------------------------------------ deposits

    /// @notice Deposit `amount` of `token` (address(0): ETH, sent as msg.value) into position
    /// `mode` and append the note `(pre, positionId, shares)`. The position must be registered
    /// (`registerPosition`). Shares: `amount` when idle; at the position's current rate for Aave.
    /// Fee-on-transfer tokens are rejected. ETH in mode 1 is wrapped and supplied as WETH; WETH
    /// itself has no mode 1 position (it would share aWETH).
    /// @param pre The note's precommitment (8 canonical limbs, SPEC §1.4); it hides the owner.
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
        if (!_isCanonical(pre)) revert NonCanonicalPrecommitment();
        uint256 id = positionId(token, mode);
        if (!registered[id]) revert PositionNotRegistered();
        if (token == address(0)) {
            if (msg.value != amount) revert WrongValue();
            shares = mode == MODE_IDLE ? amount : _depositAave(id, token, amount);
        } else {
            if (msg.value != 0) revert WrongValue();
            shares = mode == MODE_IDLE ? _depositIdle(token, amount) : _depositAave(id, token, amount);
        }
        if (shares == 0) revert ZeroShares();
        totalShares[id] += shares;
        cm = _noteCommitment(id, shares, pre);
        uint256 index = _insert(cm);
        emit Deposit(id, cm, index, amount, shares, hint);
    }

    /// `token | mode << 160`; reverts on an unknown mode or a disabled one.
    function positionId(address token, uint256 mode) public view returns (uint256) {
        if (mode > MODE_AAVE) revert BadMode();
        if (mode == MODE_AAVE) {
            if (address(aavePool) == address(0)) revert AaveDisabled();
            // ETH's Aave position holds the aWETH; a WETH one would share that balance.
            if (token == address(0) ? address(weth) == address(0) : token == address(weth)) {
                revert BadMode();
            }
        }
        return uint256(uint160(token)) | (mode << 160);
    }

    /// The token an Aave position supplies: WETH for ETH.
    function _reserve(address token) private view returns (address) {
        return token == address(0) ? address(weth) : token;
    }

    function _depositIdle(address token, uint256 amount) private returns (uint256) {
        _pullExact(token, amount);
        return amount;
    }

    /// Shares at the rate before the supply: `amount · (S + V) / (A + 1)`, rounded down. ETH
    /// (token 0, received as msg.value) is wrapped and supplied as WETH.
    function _depositAave(uint256 id, address token, uint256 amount) private returns (uint256 shares) {
        address reserve = _reserve(token);
        address aToken = _aToken(reserve);
        shares = amount * (totalShares[id] + VIRTUAL_SHARES) / (IERC20Min(aToken).balanceOf(address(this)) + 1);
        if (shares > MAX_SHARES) revert AmountTooLarge();
        uint256 idleBefore;
        if (token == address(0)) {
            idleBefore = IERC20Min(reserve).balanceOf(address(this));
            weth.deposit{value: amount}();
        } else {
            idleBefore = _pullExact(token, amount);
        }
        // Exact allowance per supply, so the Aave pool can never pull idle positions' tokens.
        _approve(reserve, address(aavePool), amount);
        aavePool.supply(reserve, amount, address(this), 0);
        if (IERC20Min(reserve).balanceOf(address(this)) != idleBefore) revert InexactTransfer();
    }

    /// The reserve's aToken, checked (seal AaveV3Vault constructor) and cached on first use.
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

    /// transferFrom with a balance-delta check (rejects fee-on-transfer); returns the balance before.
    function _pullExact(address token, uint256 amount) private returns (uint256 before) {
        before = IERC20Min(token).balanceOf(address(this));
        _call(token, abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), amount));
        if (IERC20Min(token).balanceOf(address(this)) - before != amount) revert InexactTransfer();
    }

    // ---------------------------------------------------------------------- tree

    /// eth2 deposit contract append: hash up through the levels where the new leaf completes a
    /// subtree and store the first left child met.
    function _insert(bytes32 leaf) private returns (uint256 index) {
        index = nextIndex;
        if (index >= 2 ** TREE_DEPTH - 1) revert TreeFull();
        bytes32 node = leaf;
        uint256 size = index + 1;
        for (uint256 h = 0; h < TREE_DEPTH; ++h) {
            if (size & 1 == 1) {
                branch[h] = node;
                break;
            }
            node = _compress(branch[h], node);
            size >>= 1;
        }
        nextIndex = index + 1;
    }

    /// @notice The root of the current tree (32 hashes; free in an eth_call).
    function currentRoot() public view returns (bytes32 root) {
        uint256 count = nextIndex;
        bytes memory zeros = Poseidon1Zeros.ZEROS;
        bytes memory input = new bytes(1088);
        assembly ("memory-safe") {
            let p := add(input, 32)
            mstore(p, 0)
            mstore(add(p, 32), count)
            for { let l := 0 } lt(l, 32) { l := add(l, 1) } {
                let s := mload(add(add(zeros, 32), shl(5, l)))
                if and(shr(l, count), 1) { s := sload(add(branch.slot, l)) }
                mstore(add(p, add(64, shl(5, l))), s)
            }
        }
        (bool ok, bytes memory nodes) = hasher.staticcall(input);
        if (!ok || nodes.length != 1024) revert HashFailed();
        assembly ("memory-safe") {
            root := mload(add(nodes, 1024))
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

    // ----------------------------------------------------------------- transact

    /// @notice Spend two notes and create three, as proved by `proof` over the 76 public values
    /// `pv` (SPEC §2.2). If `publicOut` > 0, its shares leave the pool: `assets - fee` to
    /// `recipient` and `fee` (token units) to `relayer`, or to msg.sender when `relayer` is 0.
    /// The context binds this chain, this pool and every other argument, so anyone may submit;
    /// the scope binds the nullifiers to this pool. A refund of pending notes (`refund = 1`)
    /// needs a root committed at least REFUND_DELAY ago (SPEC §1.7).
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
        // Proofs bound to an action run only through their adapter (`transactForAction`).
        if (actionHash != bytes32(0)) revert ActionUnsupported();
        _transact(proof, pv, recipient, relayer, fee, actionHash, memoHash, hint, expiry);
    }

    /// @notice `transact` for an adapter (intents, RFQ): the proof binds `actionHash` ≠ 0 and the
    /// caller as recipient, so only the adapter the proof names can run it, and only for the
    /// action it committed to. `publicOut` (possibly 0) is paid to the caller, less `fee` to
    /// `relayer` (the caller when 0).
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
        _transact(proof, pv, msg.sender, relayer, fee, actionHash, memoHash, hint, expiry);
    }

    // Preserve the validation and state-update order of the single-spend path.
    // solhint-disable-next-line function-max-lines
    function _transact(
        bytes calldata proof,
        uint256[76] calldata pv,
        address recipient,
        address relayer,
        uint256 fee,
        bytes32 actionHash,
        bytes32 memoHash,
        bytes32 hint,
        uint256 expiry
    ) private {
        if (block.timestamp > expiry) revert Expired();
        TransactPV.checkCanonical(pv);
        if (!TransactPV.ctxMatches(
                pv, address(this), TransactPV.Ctx(recipient, relayer, fee, actionHash, memoHash, hint, expiry)
            )) {
            revert ContextMismatch();
        }
        if (!TransactPV.scopeMatches(pv, address(this))) revert ScopeMismatch();
        bytes32 root = TransactPV.root(pv);
        // A proof against the current, not yet committed tree commits it (at this time, so a
        // refund against it is too early).
        if (rootTime[root] == 0 && root != commitRoot()) revert UnknownRoot();
        if (TransactPV.refund(pv) && rootTime[root] + REFUND_DELAY > block.timestamp) {
            revert RefundTooEarly();
        }
        bytes32 nf0 = TransactPV.nullifier(pv, 0);
        bytes32 nf1 = TransactPV.nullifier(pv, 1);
        if (nf0 == nf1) revert DuplicateNullifier();
        if (nullifierSpent[nf0] || nullifierSpent[nf1]) revert AlreadySpent();
        uint256 shares = TransactPV.publicOut(pv);
        uint256 id = TransactPV.positionId(pv);
        if (shares == 0) {
            if (id != 0) revert PublicAssetWithoutOutput();
            if (fee != 0) revert FeeTooHigh();
        }
        if (!verifier.verify(proof, pv)) revert InvalidProof();

        nullifierSpent[nf0] = true;
        nullifierSpent[nf1] = true;
        uint256 first = _insertOutputs(pv);
        emit Transact(
            nf0,
            nf1,
            TransactPV.commitment(pv, 0),
            TransactPV.commitment(pv, 1),
            TransactPV.commitment(pv, 2),
            first,
            memoHash,
            hint
        );
        if (shares != 0) {
            _payout(id, shares, recipient, relayer == address(0) ? msg.sender : relayer, fee);
        }
    }

    /// Appends the three output commitments; returns the first one's index.
    function _insertOutputs(uint256[76] calldata pv) private returns (uint256 first) {
        first = _insert(TransactPV.commitment(pv, 0));
        _insert(TransactPV.commitment(pv, 1));
        _insert(TransactPV.commitment(pv, 2));
    }

    // -------------------------------------------------------------- consolidate

    /// @notice Merge up to eight notes of one owner and one position into one note of that
    /// owner, as proved by `proof` over the 93 public values `pv` (SPEC §6.2, §6.10). Every
    /// one of the 8 nullifiers, dummy or real, is checked unspent and stored, so the chain cannot
    /// tell how many inputs were real. Nothing leaves the pool. The ctx binds this chain, this
    /// pool, `relayer`, `memoHash`, `hint` and `expiry`, with recipient, fee and actionHash 0.
    /// Anyone may submit the proof.
    function consolidate(
        bytes calldata proof,
        uint256[93] calldata pv,
        address relayer,
        bytes32 memoHash,
        bytes32 hint,
        uint256 expiry
    ) external nonReentrant {
        IConsolidateVerifier cv = consolidateVerifier;
        if (address(cv) == address(0)) revert ConsolidateDisabled();
        if (block.timestamp > expiry) revert Expired();
        ConsolidatePV.checkCanonical(pv);
        if (!ConsolidatePV.ctxMatches(pv, address(this), relayer, memoHash, hint, expiry)) {
            revert ContextMismatch();
        }
        if (!ConsolidatePV.scopeMatches(pv, address(this))) revert ScopeMismatch();
        bytes32 root = ConsolidatePV.root(pv);
        // A proof against the current, not yet committed tree commits it.
        if (rootTime[root] == 0 && root != commitRoot()) revert UnknownRoot();
        // Marked one by one: a repeated nullifier fails here too (the AIR excludes it already).
        bytes32[8] memory nf;
        for (uint256 i = 0; i < ConsolidatePV.N_IN; ++i) {
            nf[i] = ConsolidatePV.nullifier(pv, i);
            if (nullifierSpent[nf[i]]) revert AlreadySpent();
            nullifierSpent[nf[i]] = true;
        }
        if (!cv.verify(proof, pv)) revert InvalidProof();
        bytes32 cm = ConsolidatePV.commitment(pv);
        uint256 index = _insert(cm);
        emit Consolidate(nf, cm, index, memoHash, hint);
    }

    /// @notice The ctx limbs a consolidation proof must carry (SPEC §6.2).
    function consolidateCtx(
        address relayer,
        bytes32 memoHash,
        bytes32 hint,
        uint256 expiry
    ) external view returns (uint256[8] memory) {
        return ConsolidatePV.ctx(address(this), relayer, memoHash, hint, expiry);
    }

    /// @notice The ctx limbs a transact proof must carry (seal_core::statement::TransactCtx::limbs).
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

    /// Burns shares and delivers a public payout. ERC-20 Aave legs never enter the idle balance.
    function _payout(uint256 id, uint256 shares, address recipient, address relayer, uint256 fee) private {
        uint256 supply = totalShares[id];
        if (shares > supply) revert SharesExceedSupply();
        address token = _token(id);
        uint256 mode = id >> 160;
        uint256 assets;
        if (mode == MODE_IDLE) {
            assets = shares;
            if (fee > assets) revert FeeTooHigh();
            if (assets > fee && recipient == address(0)) revert ZeroRecipient();
        } else if (mode == MODE_AAVE && address(aavePool) != address(0)) {
            assets = _redeemAave(token, shares, supply, recipient, relayer, fee);
        } else {
            revert BadMode();
        }
        totalShares[id] = supply - shares;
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
        uint256 before = IERC20Min(reserve).balanceOf(payee);
        uint256 got = aavePool.withdraw(reserve, amount, payee);
        uint256 afterBalance = IERC20Min(reserve).balanceOf(payee);
        if (got != amount || afterBalance < before || afterBalance - before != amount) revert InexactTransfer();
    }

    function _payFromReserve(address token, address payee, uint256 amount) private {
        if (amount == 0) return;
        if (payee == address(0)) revert ZeroRecipient();
        if (payee == address(this) || payee == aTokenOf[token]) revert InvalidAavePayee();
        _withdrawExact(token, payee, amount);
    }

    /// One gross quote at the pre-burn rate. Aave accrues once per block. With distinct payees
    /// a second withdrawal uses the same liquidity index as the first.
    function _redeemAave(
        address token,
        uint256 shares,
        uint256 supply,
        address recipient,
        address relayer,
        uint256 fee
    ) private returns (uint256 assets) {
        assets = _aaveQuote(token, shares, supply);
        if (assets == 0) revert AaveRedeemsZero();
        if (fee > assets) revert FeeTooHigh();
        if (assets > fee && recipient == address(0)) revert ZeroRecipient();
        if (token == address(0)) {
            _withdrawExact(address(weth), address(this), assets);
            weth.withdraw(assets);
        } else if (recipient == relayer) {
            _payFromReserve(token, recipient, assets);
        } else {
            if (fee != 0 && assets > fee) assets = _splitAssets(token, assets, fee);
            _payFromReserve(token, recipient, assets - fee);
            _payFromReserve(token, relayer, fee);
        }
    }

    /// Isolates both legs of one Aave row. Only the pool can call this while settling.
    /// Reverting unwinds both payments before the caller skips the row.
    function redeemBatchAave(uint256 id, uint256 shares, BatchSlot calldata slot) external returns (uint256) {
        if (msg.sender != address(this) || !locked) revert OnlySelf();
        return _redeemAave(_token(id), shares, totalShares[id], slot.recipient, slot.relayer, slot.fee);
    }

    // ------------------------------------------------------------------- batches

    /// @notice A batch slot's side data: the ctx fields that are not public values. A batch
    /// computes ctx with `actionHash = BATCH_TAG`, so only a batch client proof matches: a direct
    /// proof (`actionHash = 0`) or one bound to an adapter's action fails `BatchContextMismatch`.
    struct BatchSlot {
        address recipient;
        address relayer;
        uint256 fee;
        bytes32 memoHash;
        bytes32 hint;
        uint256 expiry;
    }

    /// @notice Settle the rows of a verified batch (docs/SPEC.md §B.4). Only the batch
    /// settlement contract (`rootVerifier`) calls this, after it verified the root proof over
    /// the rows and their padding. Row `s` holds the 76 public values of slot `s` (layout:
    /// TransactPV), with side data `slots[s]`; 1..BATCH_SLOTS rows. For each row, in order:
    /// * reverts, functions of the calldata alone (the relayer checks them before it admits a
    ///   slot): ctx must match `slots[s]` with `actionHash = BATCH_TAG` and the scope this pool's
    ///   (`BatchContextMismatch`); the two nullifiers differ (`BatchDuplicateNullifier`);
    ///   `publicOut = 0` takes no public asset (`PublicAssetWithoutOutput`) and no fee
    ///   (`FeeTooHigh`); an idle fee is at most the output (`FeeTooHigh`); a public output names
    ///   its recipient unless all of an idle output is the fee, and a fee its relayer
    ///   (`ZeroRecipient`); the mode is enabled (`BadMode`); at most BATCH_MAX_AAVE_PAYOUTS Aave
    ///   payouts per batch (`TooManyAavePayouts`);
    /// * skipped with `BatchSlotSkipped(s, reason)`, nothing recorded and no fee paid (chain state
    ///   that can change after admission): a root that is not committed (`SKIP_UNKNOWN_ROOT`;
    ///   this function never commits the current root), expired (`SKIP_EXPIRED`), a nullifier
    ///   already spent, by an earlier row of this batch too (`SKIP_SPENT`), a refund before its
    ///   root's REFUND_DELAY (`SKIP_REFUND_EARLY`), an Aave payout that Aave cannot make or that
    ///   redeems for less than its fee (`SKIP_AAVE`);
    /// * otherwise as `transact`: both nullifiers spent, three outputs inserted, `Transact`, and
    ///   `publicOut` paid. Aave pays ERC-20 beneficiaries within their row. The pool groups
    ///   other fees by relayer and token. ETH payees get BATCH_PAY_GAS or a `claim` credit.
    ///   Idle ERC-20 transfers get BATCH_TOKEN_GAS.
    /// Then `BatchSubmitted(digest, settled, skipped)`.
    // Keep the batch's checks and atomic writes together.
    // solhint-disable-next-line function-max-lines
    function settleVerified(
        bytes32 digest,
        uint256[76][] calldata rows,
        BatchSlot[] calldata slots
    ) external nonReentrant {
        if (msg.sender != rootVerifier) revert InvalidProof();
        uint256 n = slots.length;
        if (n == 0 || n > BATCH_SLOTS || n != rows.length) revert InvalidProof();
        uint256 settled;
        uint256 aave;
        address feeTo;
        address feeToken;
        uint256 feeDue;
        for (uint256 s = 0; s < n; ++s) {
            uint256[76] calldata pv = rows[s];
            BatchSlot calldata m = slots[s];
            address relayer = m.relayer;
            uint256 fee = m.fee;
            if (
                !TransactPV.ctxMatches(
                        pv,
                        address(this),
                        TransactPV.Ctx(m.recipient, relayer, fee, BATCH_TAG, m.memoHash, m.hint, m.expiry)
                    ) || !TransactPV.scopeMatches(pv, address(this))
            ) {
                revert BatchContextMismatch(s);
            }
            bytes32 nf0 = TransactPV.nullifier(pv, 0);
            bytes32 nf1 = TransactPV.nullifier(pv, 1);
            if (nf0 == nf1) revert BatchDuplicateNullifier(s);
            uint256 shares = TransactPV.publicOut(pv);
            uint256 id = TransactPV.positionId(pv);
            if (fee != 0 && relayer == address(0)) revert ZeroRecipient();
            if (shares == 0) {
                if (id != 0) revert PublicAssetWithoutOutput();
                if (fee != 0) revert FeeTooHigh();
            } else if (id >> 160 == MODE_IDLE) {
                if (fee > shares) revert FeeTooHigh();
                if (m.recipient == address(0) && fee != shares) revert ZeroRecipient();
            } else if (id >> 160 == MODE_AAVE && address(aavePool) != address(0)) {
                if (m.recipient == address(0)) revert ZeroRecipient();
                if (++aave > BATCH_MAX_AAVE_PAYOUTS) revert TooManyAavePayouts();
            } else {
                revert BadMode();
            }
            uint256 reason;
            uint256 rootAt = rootTime[TransactPV.root(pv)];
            if (rootAt == 0) {
                reason = SKIP_UNKNOWN_ROOT;
            } else if (block.timestamp > m.expiry) {
                reason = SKIP_EXPIRED;
            } else if (nullifierSpent[nf0] || nullifierSpent[nf1]) {
                reason = SKIP_SPENT;
            } else if (TransactPV.refund(pv) && rootAt + REFUND_DELAY > block.timestamp) {
                reason = SKIP_REFUND_EARLY;
            }
            uint256 assets;
            if (reason == 0 && shares != 0) {
                bool ok;
                (ok, assets) = _batchRedeem(id, shares, m);
                if (!ok) reason = SKIP_AAVE;
            }
            if (reason != 0) {
                emit BatchSlotSkipped(s, reason);
                continue;
            }
            nullifierSpent[nf0] = true;
            nullifierSpent[nf1] = true;
            uint256 first = _insertOutputs(pv);
            emit Transact(
                nf0,
                nf1,
                TransactPV.commitment(pv, 0),
                TransactPV.commitment(pv, 1),
                TransactPV.commitment(pv, 2),
                first,
                m.memoHash,
                m.hint
            );
            ++settled;
            if (shares == 0) continue;
            address token = _token(id);
            emit Payout(id, shares, assets, m.recipient, relayer, fee);
            if (token != address(0) && id >> 160 == MODE_AAVE) continue;
            _batchPay(token, m.recipient, assets - fee);
            if (fee == 0) continue;
            if (relayer != feeTo || token != feeToken) {
                _batchPay(feeToken, feeTo, feeDue);
                (feeTo, feeToken, feeDue) = (relayer, token, 0);
            }
            feeDue += fee;
        }
        _batchPay(feeToken, feeTo, feeDue);
        emit BatchSubmitted(digest, settled, n - settled);
    }

    /// An Aave failure skips just this row. Neither payment nor the share burn can
    /// survive a failed second leg. Idle assets and unwrapped ETH are paid by the loop.
    function _batchRedeem(uint256 id, uint256 shares, BatchSlot calldata slot) private returns (bool, uint256) {
        uint256 supply = totalShares[id];
        if (shares > supply) revert SharesExceedSupply();
        uint256 assets = shares;
        if (id >> 160 == MODE_AAVE) {
            try this.redeemBatchAave(id, shares, slot) returns (uint256 paid) {
                assets = paid;
            } catch {
                return (false, 0);
            }
        }
        totalShares[id] = supply - shares;
        return (true, assets);
    }

    /// Pays a batch payee with bounded gas: ETH gets BATCH_PAY_GAS and no return data is copied
    /// (a failure is credited for `claim`); an ERC-20 `transfer` gets BATCH_TOKEN_GAS, reads at
    /// most 32 bytes back, and must succeed.
    function _batchPay(address token, address payee, uint256 amount) private {
        if (amount == 0) return;
        bool ok;
        if (token == address(0)) {
            assembly ("memory-safe") {
                ok := call(BATCH_PAY_GAS, payee, amount, 0, 0, 0, 0)
            }
            if (!ok) {
                pending[payee] += amount;
                emit PayoutDeferred(payee, amount);
            }
            return;
        }
        assembly ("memory-safe") {
            let m := mload(0x40)
            mstore(m, shl(224, 0xa9059cbb))
            mstore(add(m, 4), payee)
            mstore(add(m, 36), amount)
            mstore(0, 0)
            ok := call(BATCH_TOKEN_GAS, token, 0, m, 68, 0, 32)
            // Success with no return data (from a contract) or exactly one ABI-encoded true.
            switch returndatasize()
            case 0 { ok := and(ok, gt(extcodesize(token), 0)) }
            case 32 { ok := and(ok, eq(mload(0), 1)) }
            default { ok := 0 }
        }
        if (!ok) revert TokenCallFailed();
    }

    // ------------------------------------------------------------------- payouts

    /// Push ETH; if the call fails, credit it for `claim`, so a payee that rejects ETH cannot
    /// make a relayer's transaction revert after the proof checked out.
    function _payEth(address payee, uint256 amount) private {
        if (amount == 0) return;
        (bool ok,) = payee.call{value: amount}("");
        if (!ok) {
            pending[payee] += amount;
            emit PayoutDeferred(payee, amount);
        }
    }

    function _payToken(address token, address to, uint256 amount) private {
        if (amount == 0) return;
        _call(token, abi.encodeWithSelector(0xa9059cbb, to, amount));
    }

    /// approve(spender, amount), first resetting to 0 if needed (USDT's convention).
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

    /// Success with no return data (from a contract) or exactly one ABI-encoded true
    /// (seal PrivacyPool._successfulTokenCall).
    function _tokenCallOk(address token, bool ok, bytes memory ret) private view returns (bool) {
        if (!ok) return false;
        if (ret.length == 0) return token.code.length != 0;
        return ret.length == 32 && abi.decode(ret, (uint256)) == 1;
    }

    /// Only WETH sends ETH outside `deposit` (unwrapping an Aave payout).
    receive() external payable {
        if (msg.sender != address(weth)) revert WrongValue();
    }

    function claim() external nonReentrant {
        uint256 amount = pending[msg.sender];
        if (amount == 0) revert NothingToClaim();
        pending[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit Claimed(msg.sender, amount);
    }

    // -------------------------------------------------------------------- views

    /// @notice Shares a deposit of `amount` would get now.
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
        if (id >> 160 == MODE_IDLE) return shares;
        return _aaveQuote(_token(id), shares, totalShares[id]);
    }

    /// @notice Gross token units including a fee in underlying units. Use the effective relayer
    /// (the submitter when the direct context leaves it open). Liquidity and delivery may change.
    function previewPayout(
        uint256 id,
        uint256 shares,
        address recipient,
        address relayer,
        uint256 fee
    ) external view returns (uint256 assets) {
        assets = previewRedeem(id, shares);
        if (fee > assets) revert FeeTooHigh();
        address token = _token(id);
        if (id >> 160 == MODE_AAVE && token != address(0) && fee != 0 && assets > fee && recipient != relayer) {
            assets = _splitAssets(token, assets, fee);
        }
    }

    /// @notice `cm = compress(out(TAG_NOTE ‖ pre ‖ asset ‖ 0), shares)` (SPEC §1.4).
    function noteCommitment(uint256 id, uint256 shares, bytes32 pre) external view returns (bytes32) {
        if (!_isCanonical(pre)) revert NonCanonicalPrecommitment();
        if (shares > MAX_SHARES) revert AmountTooLarge();
        return _noteCommitment(id, shares, pre);
    }

    /// The token of a position (its low 160 bits; the mode sits above them).
    function _token(uint256 id) private pure returns (address) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return address(uint160(id));
    }

    // ------------------------------------------------------------------ hashing

    /// SPEC §1.4: block₀ = `TAG_NOTE ‖ pre[0..8] ‖ asset[0..6] ‖ 0` (one permutation, first
    /// 8 lanes kept), then `compress(c1, shares[0..8])`. `pre` canonical, `shares` < 2^128.
    function _noteCommitment(uint256 id, uint256 shares, bytes32 pre) internal view returns (bytes32 cm) {
        uint256[16] memory b;
        b[0] = TAG_NOTE;
        uint256[8] memory p = TransactPV.digestLimbs(pre);
        for (uint256 i = 0; i < 8; ++i) {
            b[1 + i] = p[i];
        }
        uint256[6] memory a = TransactPV.assetLimbs(id);
        for (uint256 m = 0; m < 6; ++m) {
            b[9 + m] = a[m];
        }
        address hs = hasher;
        bytes32 c1;
        assembly ("memory-safe") {
            // 512 bytes in, 16 words out (the permutation); keep lanes 0..7 as a digest word.
            let m := mload(0x40)
            let ok := staticcall(gas(), hs, b, 512, m, 512)
            if iszero(and(ok, eq(returndatasize(), 512))) {
                mstore(0, 0x832d9905) // HashFailed()
                revert(28, 4)
            }
            let x := 0
            for { let i := 0 } lt(i, 8) { i := add(i, 1) } {
                x := or(shl(32, x), mload(add(m, shl(5, i))))
            }
            c1 := x
        }
        cm = _compress(c1, TransactPV.shareDigest(shares));
    }

    function _compress(bytes32 l, bytes32 r) private view returns (bytes32 h) {
        address hs = hasher;
        assembly ("memory-safe") {
            let m := mload(0x40)
            mstore(m, l)
            mstore(add(m, 32), r)
            let ok := staticcall(gas(), hs, m, 64, m, 32)
            if iszero(and(ok, eq(returndatasize(), 32))) {
                mstore(0, 0x832d9905) // HashFailed()
                revert(28, 4)
            }
            h := mload(m)
        }
    }

    /// Eight 32-bit limbs, each < P.
    function _isCanonical(bytes32 d) private pure returns (bool ok) {
        ok = true;
        for (uint256 i = 0; i < 8; ++i) {
            if ((uint256(d) >> (32 * i)) & 0xffffffff >= P) ok = false;
        }
    }
}
