// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { SealPoolBase } from "./SealPoolBase.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";
import { IntentAdapter, IntentTerms, Intent } from "../../src/contracts/seal/adapters/IntentAdapter.sol";
import { RfqAdapter } from "../../src/contracts/seal/adapters/RfqAdapter.sol";
import { MockERC20 } from "./mocks/MockERC20.sol";

/// SealPoolBase plus both adapters, a second token (`tokenB`, no Aave reserve) and helpers that
/// build intents and RFQ legs the way their owners' provers would.
abstract contract AdapterBase is SealPoolBase {
    IntentAdapter internal intents;
    RfqAdapter internal rfq;
    MockERC20 internal tokenB;
    address internal solver = makeAddr("solver");

    function setUp() public virtual override {
        super.setUp();
        intents = new IntentAdapter(pool);
        rfq = new RfqAdapter(pool);
        tokenB = new MockERC20();
        list(pool, address(tokenB), 0);
        tokenB.mint(alice, 1e30);
        tokenB.mint(bob, 1e30);
        vm.prank(alice);
        tokenB.approve(address(pool), type(uint256).max);
        vm.prank(bob);
        tokenB.approve(address(pool), type(uint256).max);
        vm.startPrank(solver);
        token.approve(address(intents), type(uint256).max);
        tokenB.approve(address(intents), type(uint256).max);
        vm.stopPrank();
    }

    function idle(address t) internal pure returns (uint256) {
        return idOf(t, 0);
    }

    function depositB(address from, uint256 amount) internal {
        vm.prank(from);
        pool.deposit(address(tokenB), amount, digest(nonce++), 0, bytes32(0));
    }

    /// Terms with an auction over [now + 100, now + 200] and expiry now + 300.
    function terms(uint256 sellPos, uint128 sellShares, uint256 buyPos, uint128 start, uint128 end)
        internal
        returns (IntentTerms memory t)
    {
        t.sellPosition = sellPos;
        t.sellShares = sellShares;
        t.buyPosition = buyPos;
        t.startAmount = start;
        t.endAmount = end;
        t.auctionStart = uint64(block.timestamp + 100);
        t.auctionEnd = uint64(block.timestamp + 200);
        t.expiresAt = uint64(block.timestamp + 300);
        t.receivePrecommitment = digest(nonce++);
        t.nonce = bytes32(nonce++);
    }

    /// The owner's proof for `t`: publicOut = sellShares of the sell position, ctx bound to the
    /// adapter and `intentHash(t)`.
    function intentOf(IntentTerms memory t) internal returns (Intent memory i) {
        i.terms = t;
        i.memoHash = keccak256("intent memo");
        TransactPV.Ctx memory c = TransactPV.Ctx(
            address(intents), address(0), 0, intents.intentHash(t), i.memoHash, i.hint, t.expiresAt
        );
        i.pv = pvOf(stmt(t.sellPosition, t.sellShares), c);
    }

    /// Nullifier `k` of in-memory public values (TransactPV reads calldata only).
    function nfOf(uint256[76] memory pv, uint256 k) internal pure returns (bytes32 d) {
        uint256 x;
        for (uint256 i = 0; i < 8; ++i) {
            x = (x << 32) | pv[8 + 8 * k + i];
        }
        d = bytes32(x);
    }

    function one(Intent memory i) internal pure returns (Intent[] memory list) {
        list = new Intent[](1);
        list[0] = i;
    }

    function two(Intent memory a, Intent memory b) internal pure returns (Intent[] memory list) {
        list = new Intent[](2);
        list[0] = a;
        list[1] = b;
    }

    // ------------------------------------------------------------------- RFQ

    /// A leg whose output 0 is `note` (the counterparty's), bound to `tr`'s trade hash.
    function legOf(bytes32 note, RfqAdapter.Terms memory tr, uint256 id, uint256 fee, address rel)
        internal
        returns (RfqAdapter.Leg memory l)
    {
        TransactPV.Statement memory s = stmt(id, fee);
        s.commitments[0] = note;
        l.relayer = rel;
        l.fee = fee;
        l.memoHash = keccak256(abi.encode("rfq memo", note));
        bytes32 h = rfq.tradeHash(tr.makerNote, tr.takerNote, tr.deadline, tr.nonce);
        l.pv = pvOf(s, TransactPV.Ctx(address(rfq), rel, fee, h, l.memoHash, l.hint, tr.deadline));
    }

    function tradeTerms() internal returns (RfqAdapter.Terms memory tr) {
        // The notes the parties computed with pool.noteCommitment from each other's `pre`.
        tr.makerNote = pool.noteCommitment(idle(address(token)), 20e18, digest(nonce++));
        tr.takerNote = pool.noteCommitment(idle(address(tokenB)), 10e18, digest(nonce++));
        tr.deadline = block.timestamp + 600;
        tr.nonce = bytes32(nonce++);
    }
}
