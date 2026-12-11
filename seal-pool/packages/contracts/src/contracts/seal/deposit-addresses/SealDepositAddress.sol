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
}

/// What one deposit address does with what it receives. The address commits to these terms (its
/// CREATE2 clone arguments), so they never change.
/// @param position SealPool position (`token | mode << 160`) the address deposits into; its
/// token is the one the address takes (0: ETH).
/// @param precommitment The owner's note precommitment (SPEC §1.4); every sweep creates one note.
/// @param maxFee The most one sweep may pay its sender, in token units.
/// @param maxFeeBps The most one sweep may pay its sender, in basis points of the amount swept.
/// @param rescuer The only key that may move tokens the position does not take out of the address.
/// @param hint The symmetric deposit recovery hint fixed for this address.
struct DepositTerms {
    uint256 position;
    bytes32 precommitment;
    bytes32 hint;
    uint128 maxFee;
    uint16 maxFeeBps;
    address rescuer;
}

/// The rescuer's signed request to move a token the address's position does not take.
/// @param token The token to move, or zero for ETH; never the position's token.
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

/// The largest fee one sweep of `amount` may pay under `terms`: the smaller of `maxFee` and
/// `maxFeeBps` of the amount, rounded down (computed without overflow for any amount).
function depositFeeCap(uint256 amount, DepositTerms memory terms) pure returns (uint256) {
    uint256 bps = terms.maxFeeBps;
    uint256 byRate = amount / 10_000 * bps + amount % 10_000 * bps / 10_000;
    return byRate < terms.maxFee ? byRate : terms.maxFee;
}

/// @title One deposit address: turns whatever of its position's token it receives into a private
/// note for one owner
/// @notice The implementation behind every address. Each address is a minimal proxy with
/// immutable arguments `abi.encode(terms)` that its factory deploys with CREATE2 on its first
/// sweep or rescue, so the address is known, and can receive, before it has code. Only the
/// factory calls it. A sweep sends the whole balance of the position's token into the pool's
/// ordinary `deposit` for the bound precommitment and pays the sweep's sender a fee no larger
/// than either cap; it can pay nobody else, and the address holds nothing after. The rescuer may
/// move only other tokens: a deposit of the right token has no way out but the pool, whoever holds
/// any key. No owner, no upgrade, one storage slot (the rescue nonce).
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
    /// Bytes of the proxy code before the clone arguments.
    uint256 private constant PROXY_CODE = 45;

    SealPool public immutable pool;
    /// The factory that deploys every address and is their only caller.
    address public immutable factory;
    /// This implementation's own address: not a deposit address, it refuses every call.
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

    /// @notice The terms this address was created with (its clone arguments).
    function terms() public view returns (DepositTerms memory t) {
        if (address(this) == self) revert NotADepositAddress();
        bytes memory args = new bytes(address(this).code.length - PROXY_CODE);
        assembly ("memory-safe") {
            extcodecopy(address(), add(args, 32), PROXY_CODE, mload(args))
        }
        t = abi.decode(args, (DepositTerms));
    }

    /// @notice The largest fee a sweep of `amount` may pay.
    function feeCap(uint256 amount) external view returns (uint256) {
        return depositFeeCap(amount, terms());
    }

    /// @notice The EIP-712 digest the rescuer signs for `request`, in the
    /// `SEAL Deposit Address` version 1 domain of this chain and address.
    function rescueDigest(Rescue calldata request) public view returns (bytes32) {
        bytes memory enc = abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this));
        // forge-lint: disable-next-line(asm-keccak256)
        bytes32 domain = keccak256(enc);
        enc = abi.encode(RESCUE_TYPEHASH, request);
        // forge-lint: disable-next-line(asm-keccak256)
        bytes32 structHash = keccak256(enc);
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(abi.encodePacked(hex"1901", domain, structHash));
    }

    /// @notice Deposits the address's whole balance of its position's token, less `fee`, into a
    /// new note for the bound precommitment, and pays `fee` to `payee`. Factory only. No minimum
    /// shares: the pool reverts for a zero amount, zero shares or an inexact transfer.
    /// @return amount Tokens swept, the fee included.
    /// @return cm The new note commitment.
    /// @return shares Position shares the note holds.
    function sweep(
        uint256 fee,
        address payee
    ) external onlyFactory returns (uint256 amount, bytes32 cm, uint256 shares) {
        DepositTerms memory t = terms();
        // forge-lint: disable-next-line(unsafe-typecast)
        address token = address(uint160(t.position));
        uint256 mode = t.position >> 160;
        amount = _balance(token);
        if (amount == 0) revert NothingToSweep();
        if (fee >= amount) revert FeeNotBelowAmount(fee, amount);
        uint256 cap = depositFeeCap(amount, t);
        if (fee > cap) revert FeeAboveCap(fee, cap);
        uint256 net = amount - fee;
        if (token == address(0)) {
            (cm, shares) = pool.deposit{value: net}(token, net, t.precommitment, mode, t.hint);
            if (fee != 0) _sendEth(payee, fee);
        } else {
            _approve(token, address(pool), net);
            (cm, shares) = pool.deposit(token, net, t.precommitment, mode, t.hint);
            _approve(token, address(pool), 0);
            if (fee != 0) _call(token, abi.encodeWithSelector(0xa9059cbb, payee, fee));
        }
        uint256 left = _balance(token);
        if (left != 0) revert ResidualBalance(left);
    }

    /// @notice Moves the address's whole balance of a token its position does not take: `fee` to
    /// `payee` and the rest to the rescue's recipient, under the rescuer's signature. Factory
    /// only. The nonce is consumed before any token call; the bound token's balance may not fall.
    /// @param signature The rescuer's 65-byte `r || s || v` signature over `rescueDigest`.
    /// @return amount The balance moved, the fee included.
    function rescue(
        Rescue calldata request,
        bytes calldata signature,
        address payee
    ) external onlyFactory returns (uint256 amount) {
        DepositTerms memory t = terms();
        // forge-lint: disable-next-line(unsafe-typecast)
        address token = address(uint160(t.position));
        if (block.timestamp > request.deadline) revert RescueExpired();
        if (request.nonce != rescueNonce) revert InvalidNonce();
        if (_recover(rescueDigest(request), signature) != t.rescuer) revert InvalidSignature();
        ++rescueNonce;
        if (request.token == token) revert BoundToken(request.token);
        address to = request.to;
        if (
            to == address(0) || to == address(this) || to == address(pool) || to == factory || to == self
                || to == request.token
        ) revert InvalidRecipient(to);
        uint256 bound = _balance(token);
        amount = _balance(request.token);
        if (amount == 0) revert NothingToRescue();
        if (request.fee >= amount) revert FeeNotBelowAmount(request.fee, amount);
        if (request.token == address(0)) {
            if (request.fee != 0) _sendEth(payee, request.fee);
            _sendEth(to, amount - request.fee);
        } else {
            if (request.fee != 0) {
                _call(request.token, abi.encodeWithSelector(0xa9059cbb, payee, request.fee));
            }
            _call(request.token, abi.encodeWithSelector(0xa9059cbb, to, amount - request.fee));
        }
        if (_balance(token) < bound) revert BoundBalanceChanged();
    }

    /// Takes ETH only for an ETH position; the next sweep deposits it. A deployed token address
    /// refuses ETH, so a mistaken withdrawal fails at its sender instead of waiting for a rescue.
    receive() external payable {
        if (terms().position & type(uint160).max != 0) revert NotAnEthAddress();
    }

    /// ECDSA recovery of a 65-byte `r || s || v` signature: low `s` only, v 27 or 28 (as
    /// OpenZeppelin's ECDSA.recover), and never the zero address.
    function _recover(bytes32 digest, bytes calldata sig) private pure returns (address signer) {
        if (sig.length != 65) revert InvalidSignature();
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(s) > S_MAX || (v != 27 && v != 28)) revert InvalidSignature();
        signer = ecrecover(digest, v, r, s);
        if (signer == address(0)) revert InvalidSignature();
    }

    function _balance(address token) private view returns (uint256) {
        return token == address(0) ? address(this).balance : IERC20Dep(token).balanceOf(address(this));
    }

    /// Forwards all gas and copies no return data (the rescuer chose `to`, the submitter chose
    /// to submit).
    function _sendEth(address to, uint256 amount) private {
        bool ok;
        assembly ("memory-safe") {
            ok := call(gas(), to, amount, 0, 0, 0, 0)
        }
        if (!ok) revert EthTransferFailed(to);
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
