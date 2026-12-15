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

import {IRootVerifier} from "../verifiers/IRootVerifier.sol";
import {SealPool} from "../pool/SealPool.sol";
import {NUM_QUERIES as ROOT16_QUERIES} from "../verifiers/generated/RootTransact16P100Constants.sol";

interface IPathVerifier {
    function authenticate(bool fri, bytes calldata opening) external;
}

/// The batch route of SealPool (docs/SPEC.md §B.4), configured as the pool's immutable
/// `rootVerifier`: the only caller of `SealPool.settleVerified`. The 16-slot aggregate verifier
/// (RootVerifierTransact16P100) is fixed at deployment. Anyone can pay for verification,
/// transport or settlement: four transactions, `authenticateCompact` for the FRI and the input
/// paths, `certify`, then `settle` with an empty proof.
contract BatchSettlement {
    uint256 private constant P = 2_130_706_433;
    uint256 private constant INVERSE_MONTGOMERY = 1_057_030_144;
    IRootVerifier public immutable aggregateVerifier;
    mapping(bytes32 digest => bool) public certified;

    error InvalidBatch();
    error InvalidProof();

    constructor(IRootVerifier aggregate) {
        if (address(aggregate).code.length == 0) revert InvalidProof();
        aggregateVerifier = aggregate;
    }

    /// Lossless transport for the 16-slot key (ROOT16_QUERIES queries, 24 input or 8 FRI columns).
    /// A 3-byte bitmap selects columns with one repeated digest. Query indices fit in 24 bits.
    /// The verifier authenticates the reconstructed opening with the original Merkle checks.
    function authenticateCompact(bool fri, bytes calldata packet) external {
        uint256 columns = fri ? 8 : 24;
        uint256 roots = fri ? 256 : 96;
        uint256 column = 32 * ROOT16_QUERIES;
        if (packet.length < 3 + roots + 3 * ROOT16_QUERIES || packet.length > 128 * 1024) revert InvalidBatch();
        uint256 mask = uint24(bytes3(packet[:3]));
        if (mask >> columns != 0) revert InvalidBatch();
        uint256 extra = 29 * ROOT16_QUERIES;
        for (uint256 bits = mask; bits != 0; bits &= bits - 1) {
            extra += column - 32;
        }
        bytes memory opening = new bytes(packet.length - 3 + extra);
        assembly ("memory-safe") {
            let src := add(packet.offset, 3)
            let end := add(packet.offset, packet.length)
            let dst := add(opening, 32)
            calldatacopy(dst, src, roots)
            dst := add(dst, roots)
            src := add(src, roots)
            for { let k := 0 } lt(k, ROOT16_QUERIES) { k := add(k, 1) } {
                mstore(dst, shr(232, calldataload(src)))
                dst := add(dst, 32)
                src := add(src, 3)
            }
            for { let c := 0 } lt(c, columns) { c := add(c, 1) } {
                switch and(shr(c, mask), 1)
                case 0 {
                    if gt(add(src, column), end) { revert(0, 0) }
                    calldatacopy(dst, src, column)
                    src := add(src, column)
                    dst := add(dst, column)
                }
                default {
                    if gt(add(src, 32), end) { revert(0, 0) }
                    let digest := calldataload(src)
                    src := add(src, 32)
                    let next := add(dst, column)
                    for {} lt(dst, next) { dst := add(dst, 32) } { mstore(dst, digest) }
                }
            }
            calldatacopy(dst, src, sub(end, src))
        }
        IPathVerifier(address(aggregateVerifier)).authenticate(fri, opening);
    }

    /// Verify the root proof's prefix against `digest` once both path sets are authenticated,
    /// before settlement when they would exceed the gas limit together.
    function certify(bytes calldata proof, bytes32 digest) external {
        if (certified[digest]) return;
        if (!aggregateVerifier.verify(proof, _limbs(digest))) revert InvalidProof();
        certified[digest] = true;
    }

    /// Settle 1..16 rows: `packed` holds the real rows (Montgomery little-endian u32, 496 bytes
    /// each) followed by exactly one padding row when there are fewer than 16, which stands for
    /// every remaining slot of the statement. An empty proof redeems a previous certification
    /// (it may be redeemed again: rows already settled are skipped as spent). The pool checks
    /// each row and settles or skips it (`SealPool.settleVerified`).
    function settle(
        SealPool pool,
        bytes calldata proof,
        bytes calldata packed,
        SealPool.BatchSlot[] calldata slots
    ) external {
        uint256 n = slots.length;
        if (n == 0 || n > 16 || packed.length != 496 * (n < 16 ? n + 1 : n)) revert InvalidBatch();
        bytes32 digest;
        if (n == 16) {
            digest = keccak256(packed);
        } else {
            bytes calldata padding = packed[n * 496:];
            // pubAsset, publicOut, ctx, scope and refund are all zero in the padding witness.
            // A settlement row carries this pool's scope and a ctx bound to the batch tag, so no
            // real row can stand in the padding suffix.
            for (uint256 i = 96 * 4; i < 496; i += 4) {
                if (bytes4(padding[i:i + 4]) != 0) revert InvalidBatch();
            }
            bytes memory full = new bytes(16 * 496);
            assembly ("memory-safe") {
                let dest := add(full, 32)
                calldatacopy(dest, packed.offset, packed.length)
                for { let i := add(n, 1) } lt(i, 16) { i := add(i, 1) } {
                    calldatacopy(add(dest, mul(i, 496)), padding.offset, 496)
                }
                digest := keccak256(dest, 7936)
            }
        }
        if (proof.length == 0) {
            if (!certified[digest]) revert InvalidProof();
        } else if (!aggregateVerifier.verify(proof, _limbs(digest))) {
            revert InvalidProof();
        }
        uint256[124][] memory rows = new uint256[124][](n);
        for (uint256 i; i < n; ++i) {
            rows[i] = _decode(packed, i);
        }
        pool.settleVerified(digest, rows, slots);
    }

    function _limbs(bytes32 digest) private pure returns (uint256[16] memory limbs) {
        for (uint256 i; i < 16; ++i) {
            limbs[i] = uint8(digest[2 * i]) | uint256(uint8(digest[2 * i + 1])) << 8;
        }
    }

    function _decode(bytes calldata v, uint256 s) private pure returns (uint256[124] memory pv) {
        uint256 bad;
        assembly ("memory-safe") {
            let src := add(v.offset, mul(s, 496))
            // Thirty-one groups of four field elements per slot. Reverse bytes within
            // each u32 in parallel, then convert each Montgomery value to canonical.
            for { let i := 0 } lt(i, 124) { i := add(i, 4) } {
                let w := shr(128, calldataload(add(src, shl(2, i))))
                let m := 0x00ff00ff00ff00ff00ff00ff00ff00ff
                w := or(shl(8, and(w, m)), and(shr(8, w), m))
                m := 0x0000ffff0000ffff0000ffff0000ffff
                w := or(shl(16, and(w, m)), and(shr(16, w), m))
                let x0 := shr(96, w)
                let x1 := and(shr(64, w), 0xffffffff)
                let x2 := and(shr(32, w), 0xffffffff)
                let x3 := and(w, 0xffffffff)
                if iszero(and(and(lt(x0, P), lt(x1, P)), and(lt(x2, P), lt(x3, P)))) {
                    bad := 1
                    break
                }
                let dst := add(pv, shl(5, i))
                mstore(dst, mulmod(x0, INVERSE_MONTGOMERY, P))
                mstore(add(dst, 32), mulmod(x1, INVERSE_MONTGOMERY, P))
                mstore(add(dst, 64), mulmod(x2, INVERSE_MONTGOMERY, P))
                mstore(add(dst, 96), mulmod(x3, INVERSE_MONTGOMERY, P))
            }
        }
        if (bad != 0) revert InvalidBatch();
    }
}
