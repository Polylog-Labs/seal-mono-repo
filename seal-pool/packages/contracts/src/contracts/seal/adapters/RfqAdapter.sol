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
import {TransactPV} from "../verifiers/TransactPV.sol";

/// @title Private RFQ on SealPool: two transact legs settled atomically
/// @notice A maker and a taker agree off-chain on a trade. Each proves one ordinary transact leg
/// whose output 0 is the note for the counterparty, `noteCommitment(position, shares, pre)` built
/// from the counterparty's precommitment, and binds `actionHash = tradeHash(...)` with this
/// adapter as recipient and `expiry = deadline`. Notes are named by who **receives** them:
/// `makerNote` pays the maker (it is the taker leg's `cmOut[0]`), `takerNote` pays the taker (the
/// maker leg's `cmOut[0]`). `settle` runs both legs or neither.
///
/// Privacy: with `publicOut = 0` a leg shows only nullifiers, commitments and ctx, so the chain
/// sees neither assets, amounts nor parties, and no tokens move. Relayer fee rule: the maker leg
/// has `publicOut = 0`; the taker leg has `publicOut = fee`, either 0 (self-submit) or paid to a
/// nonzero relayer from an **idle** position (shares = token units, so the whole `publicOut` is
/// the fee and the adapter receives nothing). A fee leg reveals its position and the fee.
contract RfqAdapter {
    /// Domain tag of trade hashes.
    bytes32 public constant RFQ_DOMAIN = keccak256("pq3.rfq");

    SealPool public immutable pool;

    /// One party's leg: its proof and the ctx fields not fixed by the trade.
    struct Leg {
        bytes proof;
        uint256[124] pv;
        address relayer;
        uint256 fee;
        bytes32 memoHash;
        bytes32 hint;
    }

    /// @param makerNote The note the maker receives (the taker leg's output 0).
    /// @param takerNote The note the taker receives (the maker leg's output 0).
    /// @param deadline Last settle time; both legs' ctx `expiry`.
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

    /// @notice The action hash both legs bind:
    /// `keccak256(abi.encode(RFQ_DOMAIN, chainId, adapter, makerNote, takerNote, deadline, nonce))`.
    /// It commits to the two notes, not to ctx, so it has no cycle.
    function tradeHash(
        bytes32 makerNote,
        bytes32 takerNote,
        uint256 deadline,
        bytes32 nonce
    ) public view returns (bytes32) {
        // forge-lint: disable-start(asm-keccak256)
        return keccak256(abi.encode(RFQ_DOMAIN, block.chainid, address(this), makerNote, takerNote, deadline, nonce));
        // forge-lint: disable-end(asm-keccak256)
    }

    /// @notice Runs both legs. Anyone may submit a matching pair.
    function settle(Leg calldata maker, Leg calldata taker, Terms calldata terms) external returns (bytes32 hash) {
        if (block.timestamp > terms.deadline) revert TradeExpired();
        if (terms.makerNote == terms.takerNote) revert SameNote();
        if (
            TransactPV.commitment(maker.pv, 0) != terms.takerNote
                || TransactPV.commitment(taker.pv, 0) != terms.makerNote
        ) revert NoteMismatch();
        if (TransactPV.publicOut(maker.pv) != 0) revert MakerLegPublic();
        uint256 out = TransactPV.publicOut(taker.pv);
        if (out != taker.fee) revert FeeRule();
        if (out != 0) {
            // Mode 0 (idle): the fee in token units is exactly `publicOut` shares.
            bool idle = TransactPV.positionId(taker.pv) >> 160 == 0;
            if (taker.relayer == address(0) || !idle) revert FeeRule();
        }
        _unspent(maker.pv, taker.pv);
        hash = tradeHash(terms.makerNote, terms.takerNote, terms.deadline, terms.nonce);
        pool.transactForAction(
            maker.proof, maker.pv, maker.relayer, maker.fee, hash, maker.memoHash, maker.hint, terms.deadline
        );
        pool.transactForAction(
            taker.proof, taker.pv, taker.relayer, taker.fee, hash, taker.memoHash, taker.hint, terms.deadline
        );
        emit RfqSettled(hash, terms.makerNote, terms.takerNote);
    }

    /// Every nullifier of the pair unspent and named once, so a pair one party already spent
    /// elsewhere fails on storage reads, before any proof is verified. The pool checks again.
    function _unspent(uint256[124] calldata a, uint256[124] calldata b) private view {
        bytes32[4] memory nf = [
            TransactPV.nullifier(a, 0),
            TransactPV.nullifier(a, 1),
            TransactPV.nullifier(b, 0),
            TransactPV.nullifier(b, 1)
        ];
        for (uint256 i = 0; i < 4; ++i) {
            if (pool.nullifierSpent(nf[i])) revert AlreadySpent(nf[i]);
            for (uint256 j = 0; j < i; ++j) {
                if (nf[j] == nf[i]) revert AlreadySpent(nf[i]);
            }
        }
    }
}
