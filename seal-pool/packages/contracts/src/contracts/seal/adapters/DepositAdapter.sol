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

/// @notice EIP-712 authorization binding a deposit and its fee cap to one executor.
/// @param owner Account authorizing the token pull.
/// @param position SealPool position of the new note (`token | mode << 160`, ERC-20 only).
/// @param amount Gross token amount, including the relayer fee.
/// @param precommitment Canonical digest hiding the note owner (SPEC §1.4).
/// @param minShares Minimum shares minted at execution, accounting for Aave rate changes.
/// @param memoHash Memo digest emitted for the owner's wallet.
/// @param executor Only account authorized to submit the request and receive the fee.
/// @param maxFee Maximum fee the executor may deduct from the gross amount.
/// @param nonce The owner's next unused nonce in this adapter.
/// @param deadline Inclusive expiry shared with the optional permit.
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

/// @notice Deposit ERC-20s into a private note on behalf of the signing owner.
/// @dev A permit authorizes spending only. The separate deposit signature binds the note,
/// position, minimum shares, executor and fee cap (SPEC §4.8).
contract DepositAdapter {
    bytes32 public constant DEPOSIT_TYPEHASH = keccak256(
        "DepositRequest(address owner,uint256 position,uint256 amount,bytes32 precommitment,uint256 minShares,bytes32 memoHash,bytes32 hint,address executor,uint256 maxFee,uint256 nonce,uint256 deadline)"
    );
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("Seal Deposit");
    bytes32 private constant VERSION_HASH = keccak256("1");
    /// EIP-2 limits s to half the curve order.
    uint256 private constant HALF_ORDER = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    SealPool public immutable pool;
    uint256 private immutable cachedChainId;
    bytes32 private immutable cachedDomainSeparator;

    /// Nonces advance in order on successful deposits and cancellations.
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
        // EIP-712 signs the 0x1901 prefix, domain separator and struct hash in that order.
        bytes32 domain = domainSeparator();
        assembly ("memory-safe") {
            let data := mload(0x40)
            mstore(data, hex"1901")
            mstore(add(data, 2), domain)
            mstore(add(data, 34), structHash)
            d := keccak256(data, 66)
        }
    }

    /// @notice Deposit the net amount, enforce the owner's minimum shares and pay the executor.
    /// @param signature Owner's 65-byte signature over depositDigest(r), encoded as r || s || v.
    /// @param permitSignature Optional ERC-2612 permit for the full amount with the same deadline.
    function deposit(
        DepositRequest calldata r,
        uint256 fee,
        bytes calldata signature,
        bytes calldata permitSignature
    ) external nonReentrant returns (bytes32 cm, uint256 shares) {
        DepositRequest calldata request = r;
        (address token, uint256 mode) = _authorizeDeposit(request, fee, signature);
        if (permitSignature.length != 0 && permitSignature.length != 65) {
            revert InvalidPermitLength(permitSignature.length);
        }
        // Consume the nonce before the permit or any other token call.
        ++nonces[request.owner];
        _permit(token, request, permitSignature);
        uint256 balanceBefore = _pullDeposit(token, request.owner, request.amount);

        uint256 net = request.amount - fee;
        if (!TokenCalls.approve(token, address(pool), net)) revert TokenCallFailed();
        // The deposit lock is held and the owner nonce has already been consumed.
        // forge-lint: disable-next-line
        (cm, shares) = pool.deposit(token, net, request.precommitment, mode, request.hint);
        if (!TokenCalls.approve(token, address(pool), 0)) revert TokenCallFailed();
        if (shares < request.minShares) revert TooFewShares(shares);

        if (fee != 0) _payExecutor(token, fee);
        // Even one residual or missing unit violates the signed deposit.
        // forge-lint: disable-next-line
        if (IERC20Dep(token).balanceOf(address(this)) != balanceBefore) revert ResidualBalance();
        // Report the actual shares after all transfers, still under the deposit lock.
        // forge-lint: disable-next-item
        emit SponsoredDeposit(
            request.owner, request.position, msg.sender, request.amount, fee, shares, cm, request.memoHash
        );
    }

    /// @notice Invalidate the caller's next deposit nonce.
    function cancel() external {
        uint256 nonce = nonces[msg.sender]++;
        emit NonceCancelled(msg.sender, nonce);
    }

    function _authorizeDeposit(
        DepositRequest calldata request,
        uint256 fee,
        bytes calldata signature
    ) private view returns (address token, uint256 mode) {
        if (msg.sender != request.executor) revert Unauthorized();
        if (fee > request.maxFee) revert FeeAboveCap();
        if (request.maxFee >= request.amount) revert FeeNotBelowAmount();
        // The signed deadline is inclusive and uses the same clock as the permit.
        // forge-lint: disable-next-line
        if (block.timestamp > request.deadline) revert DepositExpired();
        if (request.nonce != nonces[request.owner]) revert InvalidNonce();

        token = Position.token(request.position);
        mode = Position.mode(request.position);
        if (token == address(0)) revert EthUnsupported();
        if (pool.positionId(token, mode) != request.position) revert BadPosition();
        if (_recover(depositDigest(request), signature) != request.owner) revert InvalidSignature();
    }

    function _pullDeposit(address token, address owner, uint256 amount) private returns (uint256 balanceBefore) {
        if (IERC20Dep(token).allowance(owner, address(this)) < amount) revert InsufficientAllowance();
        balanceBefore = IERC20Dep(token).balanceOf(address(this));
        if (!TokenCalls.transferFrom(token, owner, address(this), amount)) revert TokenCallFailed();
        uint256 received = IERC20Dep(token).balanceOf(address(this)) - balanceBefore;
        if (received != amount) revert InexactPull(received);
    }

    function _payExecutor(address token, uint256 fee) private {
        uint256 balanceBefore = IERC20Dep(token).balanceOf(msg.sender);
        if (!TokenCalls.transfer(token, msg.sender, fee)) revert TokenCallFailed();
        uint256 received = IERC20Dep(token).balanceOf(msg.sender) - balanceBefore;
        if (received != fee) revert InexactFee(received);
    }

    // --- Signatures ---

    function _domainSeparator() private view returns (bytes32) {
        bytes memory encoded = abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this));
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(encoded);
    }

    /// Require a canonical 65-byte signature with v equal to 27 or 28 and a nonzero signer.
    function _recover(bytes32 digest, bytes calldata signature) private pure returns (address signer) {
        if (signature.length != 65) revert InvalidSignature();
        bytes32 r = bytes32(signature[:32]);
        bytes32 s = bytes32(signature[32:64]);
        uint8 v = uint8(signature[64]);
        if ((v != 27 && v != 28) || uint256(s) > HALF_ORDER) revert InvalidSignature();
        signer = ecrecover(digest, v, r, s);
        if (signer == address(0)) revert InvalidSignature();
    }

    /// A third party may have submitted the permit first. The subsequent allowance check is authoritative.
    function _permit(address token, DepositRequest calldata request, bytes calldata signature) private {
        if (signature.length == 0) return;
        // The deposit lock is held and the signed nonce was consumed before permit.
        // forge-lint: disable-next-item
        try IERC2612(token)
            .permit(
                request.owner,
                address(this),
                request.amount,
                request.deadline,
                uint8(signature[64]),
                bytes32(signature[:32]),
                bytes32(signature[32:64])
            ) {}
            catch {}
    }
}
