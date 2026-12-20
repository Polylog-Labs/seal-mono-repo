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
import {SealPool} from "../pool/SealPool.sol";
import {TransactPV} from "../verifiers/TransactPV.sol";

/// @notice Settle two proof-bound private RFQ legs atomically.
/// @dev Each leg's first output pays the counterparty. Only the taker may have a public
/// output, limited to the relayer fee in idle shares. A fee reveals its position and amount.
contract RfqAdapter {
    /// Domain tag of trade hashes.
    bytes32 public constant RFQ_DOMAIN = keccak256("pq3.rfq");

    SealPool public immutable pool;

    /// Proof and transaction context specific to one party.
    struct Leg {
        bytes proof;
        uint256[76] pv;
        address relayer;
        uint256 fee;
        bytes32 memoHash;
        bytes32 hint;
    }

    /// @param makerNote The note the maker receives (the taker leg's output 0).
    /// @param takerNote The note the taker receives (the maker leg's output 0).
    /// @param deadline Inclusive expiry of both proofs.
    /// @param nonce The quote's identifier.
    struct Terms {
        bytes32 makerNote;
        bytes32 takerNote;
        uint256 deadline;
        bytes32 nonce;
    }

    event RfqSettled(bytes32 indexed tradeHash, bytes32 makerNote, bytes32 takerNote);

    error NoCode();
    error TradeExpired();
    error SameNote();
    error NoteMismatch();
    error MakerLegPublic();
    error FeeRule();
    error AlreadySpent(bytes32 nullifier);

    constructor(SealPool pool_) {
        if (address(pool_).code.length == 0) revert NoCode();
        pool = pool_;
    }

    /// @notice Hash both output notes and the quote terms independently of the proof contexts.
    function tradeHash(
        bytes32 makerNote,
        bytes32 takerNote,
        uint256 deadline,
        bytes32 nonce
    ) public view returns (bytes32) {
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(abi.encode(RFQ_DOMAIN, block.chainid, address(this), makerNote, takerNote, deadline, nonce));
    }

    /// @notice Submit a matching pair of legs. The maker settles first.
    function settle(Leg calldata maker, Leg calldata taker, Terms calldata terms) external returns (bytes32 hash) {
        _validateTrade(maker, taker, terms);
        _checkNullifiers(maker.pv, taker.pv);
        hash = tradeHash(terms.makerNote, terms.takerNote, terms.deadline, terms.nonce);
        _settleLeg(maker, hash, terms.deadline);
        _settleLeg(taker, hash, terms.deadline);
        // Both legs must succeed before the adapter can report this pair of notes as settled.
        // forge-lint: disable-next-line
        emit RfqSettled(hash, terms.makerNote, terms.takerNote);
    }

    function _validateTrade(Leg calldata maker, Leg calldata taker, Terms calldata terms) private view {
        // Both proofs bind the same inclusive trade deadline.
        // forge-lint: disable-next-line
        if (block.timestamp > terms.deadline) revert TradeExpired();
        if (terms.makerNote == terms.takerNote) revert SameNote();
        if (
            TransactPV.commitment(maker.pv, 0) != terms.takerNote
                || TransactPV.commitment(taker.pv, 0) != terms.makerNote
        ) revert NoteMismatch();
        if (TransactPV.publicOut(maker.pv) != 0) revert MakerLegPublic();

        uint256 publicShares = TransactPV.publicOut(taker.pv);
        if (publicShares != taker.fee) revert FeeRule();
        if (publicShares != 0) {
            // Idle shares redeem one-for-one, so the relayer receives the full public output.
            uint256 mode = Position.mode(TransactPV.positionId(taker.pv));
            if (taker.relayer == address(0) || mode != Position.IDLE) revert FeeRule();
        }
    }

    /// Reject spent or repeated inputs across both legs before paying for proof verification.
    // The four fixed inputs must all be fresh. Any spent or repeated input invalidates the pair.
    function _checkNullifiers(uint256[76] calldata maker, uint256[76] calldata taker) private view {
        bytes32[4] memory nullifiers = [
            TransactPV.nullifier(maker, 0),
            TransactPV.nullifier(maker, 1),
            TransactPV.nullifier(taker, 0),
            TransactPV.nullifier(taker, 1)
        ];
        for (uint256 i; i < nullifiers.length; ++i) {
            bytes32 nullifier = nullifiers[i];
            // forge-lint: disable-next-line
            if (pool.nullifierSpent(nullifier)) revert AlreadySpent(nullifier);
            for (uint256 j; j < i; ++j) {
                // forge-lint: disable-next-line
                if (nullifiers[j] == nullifier) revert AlreadySpent(nullifier);
            }
        }
    }

    function _settleLeg(Leg calldata leg, bytes32 hash, uint256 deadline) private {
        pool.transactForAction(leg.proof, leg.pv, leg.relayer, leg.fee, hash, leg.memoHash, leg.hint, deadline);
    }
}
