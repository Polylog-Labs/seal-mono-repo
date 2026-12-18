// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { SealPoolBase } from "./SealPoolBase.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";
import { IntentAdapter, IntentTerms, Intent } from "../../src/contracts/seal/adapters/IntentAdapter.sol";
import { RfqAdapter } from "../../src/contracts/seal/adapters/RfqAdapter.sol";
import { MockERC20 } from "./mocks/MockERC20.sol";

/// @dev Intent and RFQ fixtures add a second token without an Aave reserve.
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

    function idle(address asset) internal pure returns (uint256) {
        return idOf(asset, 0);
    }

    function depositB(address from, uint256 amount) internal {
        vm.prank(from);
        pool.deposit(address(tokenB), amount, digest(nonce++), 0, bytes32(0));
    }

    /// Terms with an auction over [now + 100, now + 200] and expiry now + 300.
    function terms(
        uint256 sellPosition,
        uint128 sellShares,
        uint256 buyPosition,
        uint128 startAmount,
        uint128 endAmount
    ) internal returns (IntentTerms memory orderTerms) {
        orderTerms.sellPosition = sellPosition;
        orderTerms.sellShares = sellShares;
        orderTerms.buyPosition = buyPosition;
        orderTerms.startAmount = startAmount;
        orderTerms.endAmount = endAmount;
        orderTerms.auctionStart = uint64(block.timestamp + 100);
        orderTerms.auctionEnd = uint64(block.timestamp + 200);
        orderTerms.expiresAt = uint64(block.timestamp + 300);
        orderTerms.receivePrecommitment = digest(nonce++);
        orderTerms.nonce = bytes32(nonce++);
    }

    /// Bind the sale to the adapter and the owner's order terms.
    function intentOf(IntentTerms memory orderTerms) internal returns (Intent memory order) {
        order.terms = orderTerms;
        order.memoHash = keccak256("intent memo");
        TransactPV.Ctx memory context = TransactPV.Ctx(
            address(intents),
            address(0),
            0,
            intents.intentHash(orderTerms),
            order.memoHash,
            order.hint,
            orderTerms.expiresAt
        );
        order.pv = encodeStatement(newStatement(orderTerms.sellPosition, orderTerms.sellShares), context);
    }

    function one(Intent memory order) internal pure returns (Intent[] memory orders) {
        orders = new Intent[](1);
        orders[0] = order;
    }

    function two(Intent memory firstOrder, Intent memory secondOrder) internal pure returns (Intent[] memory orders) {
        orders = new Intent[](2);
        orders[0] = firstOrder;
        orders[1] = secondOrder;
    }

    // ------------------------------------------------------------------- RFQ

    /// Bind the counterparty's payment in output zero to the trade hash.
    function legOf(bytes32 note, RfqAdapter.Terms memory trade, uint256 id, uint256 fee, address feeRecipient)
        internal
        returns (RfqAdapter.Leg memory tradeLeg)
    {
        TransactPV.Statement memory statement = newStatement(id, fee);
        statement.commitments[0] = note;
        tradeLeg.relayer = feeRecipient;
        tradeLeg.fee = fee;
        tradeLeg.memoHash = keccak256(abi.encode("rfq memo", note));
        bytes32 tradeHash = rfq.tradeHash(trade.makerNote, trade.takerNote, trade.deadline, trade.nonce);
        tradeLeg.pv = encodeStatement(
            statement,
            TransactPV.Ctx(address(rfq), feeRecipient, fee, tradeHash, tradeLeg.memoHash, tradeLeg.hint, trade.deadline)
        );
    }

    function tradeTerms() internal returns (RfqAdapter.Terms memory trade) {
        // Each party commits to the counterparty's receive precommitment.
        trade.makerNote = pool.noteCommitment(idle(address(token)), 20e18, digest(nonce++));
        trade.takerNote = pool.noteCommitment(idle(address(tokenB)), 10e18, digest(nonce++));
        trade.deadline = block.timestamp + 600;
        trade.nonce = bytes32(nonce++);
    }
}
