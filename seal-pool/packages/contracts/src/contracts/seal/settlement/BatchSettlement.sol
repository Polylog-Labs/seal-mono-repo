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

import {TransactPV} from "../verifiers/TransactPV.sol";
import {IRootVerifier} from "../verifiers/IRootVerifier.sol";
import {SealPool} from "../pool/SealPool.sol";
import {NUM_QUERIES} from "../verifiers/generated/RootTransact16P100Constants.sol";

interface IPathVerifier {
    function authenticate(bool fri, bytes calldata opening) external;
}

/// @notice Authenticate, certify and settle a 16-slot aggregate proof (SPEC §B.4).
/// @dev The pool trusts only its configured BatchSettlement to submit verified rows.
/// Anyone may fund the two path authentications, certification and final settlement.
contract BatchSettlement {
    uint256 private constant SLOT_COUNT = 16;
    uint256 private constant ROW_BYTES = 304; // 76 little-endian 32-bit field elements
    uint256 private constant MAX_PACKET_BYTES = 128 * 1024;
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

    /// @notice Expand a compact opening and authenticate it against the original Merkle paths.
    /// @dev A three-byte mask marks columns containing a single repeated digest.
    function authenticateCompact(bool fri, bytes calldata packet) external {
        uint256 columns = fri ? 8 : 24;
        uint256 rootBytes = fri ? 256 : 96;
        if (packet.length < 3 + rootBytes + 3 * NUM_QUERIES || packet.length > MAX_PACKET_BYTES) {
            revert InvalidBatch();
        }
        uint256 mask = uint24(bytes3(packet[:3]));
        if (mask >> columns != 0) revert InvalidBatch();
        bytes memory opening = _expandOpening(packet, rootBytes, columns, mask);
        IPathVerifier(address(aggregateVerifier)).authenticate(fri, opening);
    }

    function _expandOpening(
        bytes calldata packet,
        uint256 rootBytes,
        uint256 columns,
        uint256 mask
    ) private pure returns (bytes memory opening) {
        uint256 columnBytes = 32 * NUM_QUERIES;
        // Expand each 24-bit query index to one word and each marked digest to a full column.
        uint256 extraBytes = (32 - 3) * NUM_QUERIES;
        for (uint256 bits = mask; bits != 0; bits &= bits - 1) {
            extraBytes += columnBytes - 32;
        }
        opening = new bytes(packet.length - 3 + extraBytes);
        assembly ("memory-safe") {
            let source := add(packet.offset, 3)
            let end := add(packet.offset, packet.length)
            let destination := add(opening, 32)
            calldatacopy(destination, source, rootBytes)
            destination := add(destination, rootBytes)
            source := add(source, rootBytes)
            for { let query := 0 } lt(query, NUM_QUERIES) { query := add(query, 1) } {
                mstore(destination, shr(232, calldataload(source)))
                destination := add(destination, 32)
                source := add(source, 3)
            }
            // A truncated column invalidates the entire opening. Check its length before each copy.
            for { let column := 0 } lt(column, columns) { column := add(column, 1) } {
                switch and(shr(column, mask), 1)
                case 0 {
                    // forge-lint: disable-next-line
                    if gt(add(source, columnBytes), end) { revert(0, 0) }
                    calldatacopy(destination, source, columnBytes)
                    source := add(source, columnBytes)
                    destination := add(destination, columnBytes)
                }
                default {
                    // forge-lint: disable-next-line
                    if gt(add(source, 32), end) { revert(0, 0) }
                    let digest := calldataload(source)
                    source := add(source, 32)
                    let next := add(destination, columnBytes)
                    for {} lt(destination, next) { destination := add(destination, 32) } { mstore(destination, digest) }
                }
            }
            // Preserve the uncompressed path data following the columns.
            calldatacopy(destination, source, sub(end, source))
        }
    }

    /// @notice Verify a digest once both path sets are authenticated. Certification is idempotent.
    function certify(bytes calldata proof, bytes32 digest) external {
        if (certified[digest]) return;
        if (!aggregateVerifier.verify(proof, _digestLimbs(digest))) revert InvalidProof();
        certified[digest] = true;
    }

    /// @notice Submit the active rows under a new proof or a previously certified digest.
    /// @dev Certification is reusable. The pool skips any spent rows on replay.
    function settle(
        SealPool pool,
        bytes calldata proof,
        bytes calldata packed,
        SealPool.BatchSlot[] calldata slots
    ) external {
        uint256 count = slots.length;
        bytes32 digest = _statementDigest(packed, count);
        if (proof.length == 0) {
            if (!certified[digest]) revert InvalidProof();
        } else if (!aggregateVerifier.verify(proof, _digestLimbs(digest))) {
            revert InvalidProof();
        }
        uint256[76][] memory rows = new uint256[76][](count);
        for (uint256 i; i < count; ++i) {
            rows[i] = _decodeRow(packed, i);
        }
        pool.settleVerified(digest, rows, slots);
    }

    /// A partial batch transmits one padding row for the entire unused suffix.
    function _statementDigest(bytes calldata packed, uint256 count) private pure returns (bytes32 digest) {
        if (count == 0 || count > SLOT_COUNT) revert InvalidBatch();
        uint256 encodedRows = count < SLOT_COUNT ? count + 1 : count;
        if (packed.length != ROW_BYTES * encodedRows) revert InvalidBatch();
        // Full statements have no padding row to expand.
        // forge-lint: disable-next-line(asm-keccak256)
        if (count == SLOT_COUNT) return keccak256(packed);

        bytes calldata padding = packed[count * ROW_BYTES:];
        // Padding has zero asset, payout, context, scope and refund fields. A real row
        // must bind the pool scope and batch context, so it cannot occupy the suffix.
        for (uint256 offset = TransactPV.PUB_ASSET * 4; offset < ROW_BYTES; offset += 4) {
            // forge-lint: disable-next-line
            if (bytes4(padding[offset:offset + 4]) != 0) revert InvalidBatch();
        }
        bytes memory statement = new bytes(SLOT_COUNT * ROW_BYTES);
        assembly ("memory-safe") {
            let start := add(statement, 32)
            calldatacopy(start, packed.offset, packed.length)
            for { let i := add(count, 1) } lt(i, SLOT_COUNT) { i := add(i, 1) } {
                calldatacopy(add(start, mul(i, ROW_BYTES)), padding.offset, ROW_BYTES)
            }
            digest := keccak256(start, mload(statement))
        }
    }

    /// The root verifier reads the digest as sixteen little-endian 16-bit limbs.
    function _digestLimbs(bytes32 digest) private pure returns (uint256[16] memory limbs) {
        for (uint256 i; i < 16; ++i) {
            limbs[i] = uint8(digest[0]) | (uint256(uint8(digest[1])) << 8);
            digest <<= 16;
        }
    }

    function _decodeRow(bytes calldata packed, uint256 rowIndex) private pure returns (uint256[76] memory pv) {
        uint256 invalidLimb = 0;
        assembly ("memory-safe") {
            let source := add(packed.offset, mul(rowIndex, ROW_BYTES))
            // Nineteen groups of four field elements per slot. Reverse bytes within
            // each u32 in parallel, then convert each Montgomery value to canonical.
            for { let i := 0 } lt(i, 76) { i := add(i, 4) } {
                let word := shr(128, calldataload(add(source, shl(2, i))))
                let mask := 0x00ff00ff00ff00ff00ff00ff00ff00ff
                word := or(shl(8, and(word, mask)), and(shr(8, word), mask))
                mask := 0x0000ffff0000ffff0000ffff0000ffff
                word := or(shl(16, and(word, mask)), and(shr(16, word), mask))
                let x0 := shr(96, word)
                let x1 := and(shr(64, word), 0xffffffff)
                let x2 := and(shr(32, word), 0xffffffff)
                let x3 := and(word, 0xffffffff)
                if iszero(and(and(lt(x0, P), lt(x1, P)), and(lt(x2, P), lt(x3, P)))) {
                    invalidLimb := 1
                    break
                }
                let destination := add(pv, shl(5, i))
                mstore(destination, mulmod(x0, INVERSE_MONTGOMERY, P))
                mstore(add(destination, 32), mulmod(x1, INVERSE_MONTGOMERY, P))
                mstore(add(destination, 64), mulmod(x2, INVERSE_MONTGOMERY, P))
                mstore(add(destination, 96), mulmod(x3, INVERSE_MONTGOMERY, P))
            }
        }
        // One noncanonical limb invalidates the authenticated batch.
        // forge-lint: disable-next-line
        if (invalidLimb != 0) revert InvalidBatch();
    }
}
