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

import {MinimalProxy} from "../libraries/MinimalProxy.sol";
import {Position} from "../libraries/Position.sol";
import {TokenCalls} from "../libraries/TokenCalls.sol";
import {SealPool} from "../pool/SealPool.sol";

interface IERC20Dep {
    function balanceOf(address) external view returns (uint256);
}

/// @notice Immutable deposit terms committed to by the CREATE2 address.
/// @param position SealPool position of the bound asset. Token zero denotes ETH.
/// @param precommitment Owner precommitment used for every sweep (SPEC §1.4).
/// @param maxFee The most one sweep may pay its sender, in token units.
/// @param maxFeeBps The most one sweep may pay its sender, in basis points of the amount swept.
/// @param rescuer Only signer authorized to rescue unbound assets.
/// @param hint The symmetric deposit recovery hint fixed for this address.
struct DepositTerms {
    uint256 position;
    bytes32 precommitment;
    bytes32 hint;
    uint128 maxFee;
    uint16 maxFeeBps;
    address rescuer;
}

/// @notice Signed request to transfer an unbound asset.
/// @param token Unbound token to transfer, or zero for ETH.
/// @param to Receives the address's whole balance of `token`, less `fee`.
/// @param fee Paid to whoever submits the rescue, out of that balance.
/// @param nonce The address's next unused rescue nonce.
/// @param deadline Last timestamp at which the rescue may run.
struct Rescue {
    address token;
    address to;
    uint256 fee;
    uint256 nonce;
    uint256 deadline;
}

/// @dev Apply the lower of the absolute cap and the rounded-down rate cap.
/// Split the amount before multiplying to avoid overflow for full-width amounts.
function depositFeeCap(uint256 amount, DepositTerms memory terms) pure returns (uint256) {
    uint256 bps = terms.maxFeeBps;
    // The remainder term restores the fractional part before the final rounding.
    // forge-lint: disable-next-line(divide-before-multiply)
    uint256 byRate = amount / 10_000 * bps + amount % 10_000 * bps / 10_000;
    return byRate < terms.maxFee ? byRate : terms.maxFee;
}

/// @notice Sweep a single bound asset into the owner's note, less a capped fee.
/// @dev Each factory-created proxy stores its terms in code. The rescuer can move only
/// other assets and cannot decrease the balance reserved for the next sweep. Rescue also runs at
/// the same address on a chain where the position is not registered.
contract SealDepositAddress {
    /// EIP-712 type hash of `Rescue`.
    bytes32 public constant RESCUE_TYPEHASH =
        keccak256("Rescue(address token,address to,uint256 fee,uint256 nonce,uint256 deadline)");
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("SEAL Deposit Address");
    bytes32 private constant VERSION_HASH = keccak256("1");
    /// Largest `s` of a non-malleable ECDSA signature (half the curve order).
    uint256 private constant S_MAX = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    SealPool public immutable pool;
    /// The factory that deploys every address and is their only caller.
    address public immutable factory;
    /// Only clones have appended terms. Direct calls to the implementation cannot read them.
    address private immutable self;

    /// The nonce the address's next rescue must carry.
    uint256 public rescueNonce;
    bool private transient locked;

    error Reentrancy();
    error NotFactory(address caller);
    error NotADepositAddress();
    error NothingToSweep();
    error FeeNotBelowAmount(uint256 fee, uint256 amount);
    error FeeAboveCap(uint256 fee, uint256 cap);
    error ResidualBalance(uint256 balance);
    error NotAnEthAddress();
    error RescueExpired();
    error InvalidNonce();
    error InvalidSignature();
    error BoundToken(address token);
    error InvalidRecipient(address to);
    error NothingToRescue();
    error BoundBalanceChanged();
    error EthTransferFailed(address to);
    error TokenCallFailed();

    modifier onlyFactory() {
        if (msg.sender != factory) revert NotFactory(msg.sender);
        if (locked) revert Reentrancy();
        locked = true;
        _;
        locked = false;
    }

    constructor(SealPool pool_) {
        pool = pool_;
        factory = msg.sender;
        self = address(this);
    }

    /// @notice Decode the terms stored after the ERC-1167 runtime.
    function terms() public view returns (DepositTerms memory t) {
        if (address(this) == self) revert NotADepositAddress();
        uint256 offset = MinimalProxy.RUNTIME_LENGTH;
        bytes memory args = new bytes(address(this).code.length - offset);
        assembly ("memory-safe") {
            extcodecopy(address(), add(args, 32), offset, mload(args))
        }
        t = abi.decode(args, (DepositTerms));
    }

    /// @notice The largest fee a sweep of `amount` may pay.
    function feeCap(uint256 amount) external view returns (uint256) {
        return depositFeeCap(amount, terms());
    }

    /// @notice EIP-712 rescue digest bound to this chain and deposit address.
    function rescueDigest(Rescue calldata request) public view returns (bytes32) {
        bytes memory encoded = abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this));
        // forge-lint: disable-next-line(asm-keccak256)
        bytes32 domain = keccak256(encoded);
        encoded = abi.encode(RESCUE_TYPEHASH, request);
        // forge-lint: disable-next-line(asm-keccak256)
        bytes32 structHash = keccak256(encoded);
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(abi.encodePacked(hex"1901", domain, structHash));
    }

    /// @notice Deposit the full bound balance less the fee. Only the factory may call.
    /// @dev The pool enforces positive shares and exact token delivery.
    /// @return amount Gross balance, including the fee.
    /// @return cm Commitment of the new note.
    /// @return shares Shares minted to the note.
    function sweep(
        uint256 fee,
        address payee
    ) external onlyFactory returns (uint256 amount, bytes32 cm, uint256 shares) {
        DepositTerms memory config = terms();
        address token = Position.token(config.position);
        uint256 mode = Position.mode(config.position);
        amount = _balance(token);
        if (amount == 0) revert NothingToSweep();
        if (fee >= amount) revert FeeNotBelowAmount(fee, amount);
        uint256 cap = depositFeeCap(amount, config);
        if (fee > cap) revert FeeAboveCap(fee, cap);

        uint256 net = amount - fee;
        if (token == address(0)) {
            (cm, shares) = pool.deposit{value: net}(token, net, config.precommitment, mode, config.hint);
        } else {
            if (!TokenCalls.approve(token, address(pool), net)) revert TokenCallFailed();
            // onlyFactory holds the proxy lock through deposit and allowance cleanup.
            // forge-lint: disable-next-line
            (cm, shares) = pool.deposit(token, net, config.precommitment, mode, config.hint);
            if (!TokenCalls.approve(token, address(pool), 0)) revert TokenCallFailed();
        }
        if (fee != 0) _pay(token, payee, fee);
        uint256 remaining = _balance(token);
        if (remaining != 0) revert ResidualBalance(remaining);
    }

    /// @notice Transfer an unbound balance under the rescuer's signature. Only the factory may call.
    /// @param signature The rescuer's 65-byte r || s || v signature over rescueDigest.
    /// @return amount Gross balance, including the submitter's fee.
    function rescue(
        Rescue calldata request,
        bytes calldata signature,
        address payee
    ) external onlyFactory returns (uint256 amount) {
        DepositTerms memory config = terms();
        address boundToken = Position.token(config.position);
        // The rescuer signs the last permitted block time.
        // forge-lint: disable-next-line
        if (block.timestamp > request.deadline) revert RescueExpired();
        if (request.nonce != rescueNonce) revert InvalidNonce();
        if (_recover(rescueDigest(request), signature) != config.rescuer) revert InvalidSignature();
        _validateRescueDestination(request.token, request.to, boundToken);
        bool collectCredit;
        (amount, collectCredit) = _rescueQuote(request);
        uint256 boundBefore = _balance(boundToken);

        ++rescueNonce;
        if (collectCredit) {
            // The proxy lock stays held. A failed claim or payout also rolls back the nonce.
            // forge-lint: disable-next-line
            pool.claim();
        }
        // The submitter is paid first. Both payments revert if the bound balance falls.
        if (request.fee != 0) _pay(request.token, payee, request.fee);
        _pay(request.token, request.to, amount - request.fee);
        if (_balance(boundToken) < boundBefore) revert BoundBalanceChanged();
    }

    /// Count a deferred ETH payout once, whether it is still pending or already in the balance.
    function _rescueQuote(Rescue calldata request) private view returns (uint256 amount, bool collectCredit) {
        uint256 credit = request.token == address(0) ? pool.pending(address(this)) : 0;
        amount = _balance(request.token) + credit;
        if (amount == 0) revert NothingToRescue();
        if (request.fee >= amount) revert FeeNotBelowAmount(request.fee, amount);
        collectCredit = credit != 0;
    }

    function _validateRescueDestination(address token, address to, address boundToken) private view {
        if (token == boundToken) revert BoundToken(token);
        if (
            to == address(0) || to == address(this) || to == address(pool) || to == factory || to == self || to == token
        ) revert InvalidRecipient(to);
    }

    /// Accept ETH from anyone at an ETH address. A token address accepts it only from the pool (a
    /// withdrawal or a claimed credit), for the rescuer to move.
    receive() external payable {
        if (msg.sender != address(pool) && Position.token(terms().position) != address(0)) {
            revert NotAnEthAddress();
        }
    }

    /// Enforce canonical low-s signatures and a nonzero signer.
    function _recover(bytes32 digest, bytes calldata signature) private pure returns (address signer) {
        if (signature.length != 65) revert InvalidSignature();
        bytes32 r = bytes32(signature[0:32]);
        bytes32 s = bytes32(signature[32:64]);
        uint8 v = uint8(signature[64]);
        if (uint256(s) > S_MAX || (v != 27 && v != 28)) revert InvalidSignature();
        signer = ecrecover(digest, v, r, s);
        if (signer == address(0)) revert InvalidSignature();
    }

    /// A token with no code holds nothing. The bound token can lack code on a chain other than the
    /// one that issued the address.
    function _balance(address token) private view returns (uint256) {
        if (token == address(0)) return address(this).balance;
        if (token.code.length == 0) return 0;
        return IERC20Dep(token).balanceOf(address(this));
    }

    function _pay(address token, address to, uint256 amount) private {
        if (token != address(0)) {
            if (!TokenCalls.transfer(token, to, amount)) revert TokenCallFailed();
            return;
        }
        // Forward available gas without copying recipient-controlled return data.
        bool success;
        assembly ("memory-safe") {
            success := call(gas(), to, amount, 0, 0, 0, 0)
        }
        if (!success) revert EthTransferFailed(to);
    }
}
