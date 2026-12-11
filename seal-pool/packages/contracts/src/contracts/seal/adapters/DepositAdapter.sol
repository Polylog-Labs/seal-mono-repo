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

import {SealPool} from "../pool/SealPool.sol";

interface IERC20Dep {
    function balanceOf(address) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
}

interface IERC2612 {
    function permit(
        address owner,
        address spender,
        uint256 value,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

/// A deposit its owner signed (EIP-712) for one relayer to submit. The signature covers every
/// field.
/// @param owner Account the tokens are pulled from. It signs and needs no ETH.
/// @param position SealPool position of the new note (`token | mode << 160`, ERC-20 only).
/// @param amount Tokens pulled from the owner, the relayer's fee included.
/// @param precommitment `pre` of the new note (canonical digest, SPEC §1.4); it hides the owner.
/// @param minShares Fewest shares the note may hold (the Aave rate can move before execution).
/// @param memoHash Bound and emitted for the owner's wallet (e.g. the hash of an encrypted memo).
/// @param executor The relayer: the only account that may submit it, and the fee's payee.
/// @param maxFee Most tokens the executor may take out of `amount`; it picks `fee <= maxFee`.
/// @param nonce The owner's next unused nonce in this adapter.
/// @param deadline Last timestamp at which it may execute; a permit uses the same deadline.
/// @param hint The symmetric deposit recovery hint emitted by the pool.
struct DepositRequest {
    address owner;
    uint256 position;
    uint256 amount;
    bytes32 precommitment;
    uint256 minShares;
    bytes32 memoHash;
    bytes32 hint;
    address executor;
    uint256 maxFee;
    uint256 nonce;
    uint256 deadline;
}

/// @title Sponsored deposits into SealPool: the owner signs, a relayer pays the gas
/// @notice A token permit authorises spending, not a private destination, so the owner also
/// signs the exact deposit: position, amount, note, fee cap and the one relayer allowed to
/// submit it. The deposit is the pool's ordinary `deposit` for the owner's precommitment; no
/// proof is involved. The relayer is paid in the deposited token, at most `maxFee`. The adapter
/// holds tokens only inside the call, and its allowance to the pool is zero after it.
/// Immutable, ownerless. ETH is not supported (it cannot be pulled with a signature).
contract DepositAdapter {
    bytes32 public constant DEPOSIT_TYPEHASH = keccak256(
        "DepositRequest(address owner,uint256 position,uint256 amount,bytes32 precommitment,uint256 minShares,bytes32 memoHash,bytes32 hint,address executor,uint256 maxFee,uint256 nonce,uint256 deadline)"
    );
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("Seal Deposit");
    bytes32 private constant VERSION_HASH = keccak256("1");
    /// Largest `s` of a canonical (low-s) signature: half the curve order.
    uint256 private constant HALF_ORDER = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    SealPool public immutable pool;
    uint256 private immutable cachedChainId;
    bytes32 private immutable cachedDomainSeparator;

    /// The nonce the owner's next deposit must carry; used in order, one at a time.
    mapping(address => uint256) public nonces;
    bool private transient locked;

    /// @param commitment The new note (also in the pool's `Deposit` event, with its index).
    event SponsoredDeposit(
        address indexed owner,
        uint256 indexed position,
        address indexed executor,
        uint256 amount,
        uint256 fee,
        uint256 shares,
        bytes32 commitment,
        bytes32 memoHash
    );
    event NonceCancelled(address indexed owner, uint256 nonce);

    error Reentrancy();
    error NoCode();
    error Unauthorized();
    error EthUnsupported();
    error BadPosition();
    error FeeAboveCap();
    error FeeNotBelowAmount();
    error DepositExpired();
    error InvalidNonce();
    error InvalidSignature();
    error InvalidPermitLength(uint256 length);
    error InsufficientAllowance();
    error InexactPull(uint256 received);
    error InexactFee(uint256 received);
    error TooFewShares(uint256 shares);
    error ResidualBalance();
    error TokenCallFailed();

    modifier nonReentrant() {
        if (locked) revert Reentrancy();
        locked = true;
        _;
        locked = false;
    }

    constructor(SealPool pool_) {
        if (address(pool_).code.length == 0) revert NoCode();
        pool = pool_;
        cachedChainId = block.chainid;
        cachedDomainSeparator = _domainSeparator();
    }

    /// @notice The EIP-712 domain separator (`Seal Deposit`, version 1, this chain, this adapter).
    function domainSeparator() public view returns (bytes32) {
        return block.chainid == cachedChainId ? cachedDomainSeparator : _domainSeparator();
    }

    /// @notice The EIP-712 digest the owner signs for `r`.
    function depositDigest(DepositRequest calldata r) public view returns (bytes32 d) {
        // forge-lint: disable-next-line(asm-keccak256)
        bytes32 structHash = keccak256(abi.encode(DEPOSIT_TYPEHASH, r));
        bytes32 sep = domainSeparator();
        assembly ("memory-safe") {
            let m := mload(0x40)
            mstore(m, hex"1901")
            mstore(add(m, 2), sep)
            mstore(add(m, 34), structHash)
            d := keccak256(m, 66)
        }
    }

    /// @notice Pull `r.amount` from the owner (after its optional permit), pay `fee` to the
    /// caller and deposit the rest to `r.precommitment`. Any failure reverts the whole call and
    /// leaves the nonce unused.
    /// @param fee The executor's fee, at most `r.maxFee`.
    /// @param signature The owner's signature over `depositDigest(r)`, 65 bytes `r ‖ s ‖ v`.
    /// @param permitSignature An ERC-2612 permit of `r.amount` to this adapter with deadline
    /// `r.deadline`, same encoding; empty when the owner approved this adapter beforehand.
    function deposit(
        DepositRequest calldata r,
        uint256 fee,
        bytes calldata signature,
        bytes calldata permitSignature
    ) external nonReentrant returns (bytes32 cm, uint256 shares) {
        if (msg.sender != r.executor) revert Unauthorized();
        if (fee > r.maxFee) revert FeeAboveCap();
        if (r.maxFee >= r.amount) revert FeeNotBelowAmount();
        if (block.timestamp > r.deadline) revert DepositExpired();
        if (r.nonce != nonces[r.owner]) revert InvalidNonce();
        // forge-lint: disable-next-line(unsafe-typecast)
        address token = address(uint160(r.position));
        uint256 mode = r.position >> 160;
        if (token == address(0)) revert EthUnsupported();
        // Reverts on an unknown or disabled mode; a mismatch means bits above the mode.
        if (pool.positionId(token, mode) != r.position) revert BadPosition();
        if (_recover(depositDigest(r), signature) != r.owner) revert InvalidSignature();
        // Consumed before the permit and every token call, so none of them can reuse it.
        ++nonces[r.owner];

        _permit(token, r, permitSignature);
        if (IERC20Dep(token).allowance(r.owner, address(this)) < r.amount) {
            revert InsufficientAllowance();
        }
        uint256 held = IERC20Dep(token).balanceOf(address(this));
        _call(token, abi.encodeWithSelector(0x23b872dd, r.owner, address(this), r.amount));
        uint256 pulled = IERC20Dep(token).balanceOf(address(this)) - held;
        if (pulled != r.amount) revert InexactPull(pulled);

        uint256 net = r.amount - fee;
        _approve(token, address(pool), net);
        (cm, shares) = pool.deposit(token, net, r.precommitment, mode, r.hint);
        // The pool pulls exactly `net`; reset anyway so no allowance can ever remain.
        _approve(token, address(pool), 0);
        if (shares < r.minShares) revert TooFewShares(shares);

        if (fee != 0) {
            uint256 before = IERC20Dep(token).balanceOf(msg.sender);
            _call(token, abi.encodeWithSelector(0xa9059cbb, msg.sender, fee));
            uint256 received = IERC20Dep(token).balanceOf(msg.sender) - before;
            if (received != fee) revert InexactFee(received);
        }
        // Everything pulled has left again: `net` to the pool and `fee` to the executor.
        if (IERC20Dep(token).balanceOf(address(this)) != held) revert ResidualBalance();
        emit SponsoredDeposit(r.owner, r.position, msg.sender, r.amount, fee, shares, cm, r.memoHash);
    }

    /// @notice Invalidate the caller's next nonce: a signed, unexecuted deposit carrying it can
    /// no longer run.
    function cancel() external {
        uint256 n = nonces[msg.sender]++;
        emit NonceCancelled(msg.sender, n);
    }

    // ------------------------------------------------------------------- signatures

    function _domainSeparator() private view returns (bytes32) {
        bytes memory enc = abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this));
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(enc);
    }

    /// The signer of `digest`, rejecting malleable signatures: 65 bytes, `v` in {27, 28},
    /// `s` in the lower half of the order (EIP-2), and a nonzero recovered address.
    function _recover(bytes32 digest, bytes calldata sig) private pure returns (address signer) {
        if (sig.length != 65) revert InvalidSignature();
        bytes32 r = bytes32(sig[:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if ((v != 27 && v != 28) || uint256(s) > HALF_ORDER) revert InvalidSignature();
        signer = ecrecover(digest, v, r, s);
        if (signer == address(0)) revert InvalidSignature();
    }

    /// Submits the owner's ERC-2612 permit, if given. A permit is public once broadcast and
    /// anyone may submit it first; that must not block the deposit, so a failure is ignored and
    /// the allowance check that follows decides.
    function _permit(address token, DepositRequest calldata r, bytes calldata sig) private {
        if (sig.length == 0) return;
        if (sig.length != 65) revert InvalidPermitLength(sig.length);
        try IERC2612(token)
            .permit(
                r.owner, address(this), r.amount, r.deadline, uint8(sig[64]), bytes32(sig[:32]), bytes32(sig[32:64])
            ) {}
            catch {}
    }

    // ------------------------------------------------------------------- token calls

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

    /// Success with no return data (from a contract) or exactly one ABI-encoded true.
    function _tokenCallOk(address token, bool ok, bytes memory ret) private view returns (bool) {
        if (!ok) return false;
        if (ret.length == 0) return token.code.length != 0;
        return ret.length == 32 && abi.decode(ret, (uint256)) == 1;
    }
}
