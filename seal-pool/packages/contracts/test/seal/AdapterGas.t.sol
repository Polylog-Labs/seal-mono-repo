// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { console } from "forge-std/Test.sol";
import { AdapterBase } from "./AdapterBase.sol";
import { Intent } from "../../src/contracts/seal/adapters/IntentAdapter.sol";
import { RfqAdapter } from "../../src/contracts/seal/adapters/RfqAdapter.sol";

/// Gas per adapter flow with the mock verifier: adapter and pool logic only, so each proof's
/// verification (one per intent, two per RFQ trade) is excluded, as is calldata. Warm state:
/// positions, tree and payees exist; the mock Aave pool stands in for the real one. A leaf
/// insert costs one Poseidon compression per subtree it completes, so each figure is the mean
/// of `RUNS` consecutive runs.
contract AdapterGasTest is AdapterBase {
    uint256 internal constant RUNS = 8;

    uint256 internal a;
    uint256 internal b;
    uint256 internal aAave;

    function setUp() public override {
        super.setUp();
        a = idle(address(token));
        b = idle(address(tokenB));
        aAave = idOf(address(token), 1);
        vm.deal(relayer, 1);
        token.mint(relayer, 1);
        for (uint256 i = 0; i < 4; ++i) {
            depositB(alice, 1000e18);
            depositToken(bob, 1000e18, 0);
            depositToken(bob, 1000e18, 1);
        }
        token.mint(solver, 1e24);
        tokenB.mint(solver, 1e24);
    }

    function _fill(Intent[] memory list) internal returns (uint256 g) {
        vm.prank(solver);
        g = gasleft();
        intents.fill(list, "");
        g -= gasleft();
    }

    function _settle(uint256 fee) internal returns (uint256 g) {
        RfqAdapter.Terms memory trade = tradeTerms();
        RfqAdapter.Leg memory maker = legOf(trade.takerNote, trade, 0, 0, address(0));
        RfqAdapter.Leg memory taker =
            legOf(trade.makerNote, trade, fee == 0 ? 0 : a, fee, fee == 0 ? address(0) : relayer);
        vm.prank(relayer);
        g = gasleft();
        rfq.settle(maker, taker, trade);
        g -= gasleft();
    }

    /// Mean gas of the four intent fills (idle -> idle, idle -> Aave, Aave -> idle, crossing).
    function _intentGas() internal returns (uint256[4] memory mean) {
        for (uint256 r = 0; r < RUNS; ++r) {
            mean[0] += _fill(one(intentOf(terms(b, 10e18, a, 20e18, 20e18))));
            mean[1] += _fill(one(intentOf(terms(b, 10e18, aAave, 20e18, 20e18))));
            mean[2] += _fill(one(intentOf(terms(aAave, 10e24, b, 30e18, 20e18))));
            Intent memory firstOrder = intentOf(terms(b, 10e18, a, 20e18, 20e18));
            Intent memory secondOrder = intentOf(terms(a, 21e18, b, 10e18, 10e18));
            mean[3] += _fill(two(firstOrder, secondOrder));
        }
        for (uint256 k = 0; k < 4; ++k) {
            mean[k] /= RUNS;
        }
    }

    function test_gas_adapters() public {
        uint256[6] memory sum;
        for (uint256 r = 0; r < RUNS; ++r) {
            sum[0] += _fill(one(intentOf(terms(b, 10e18, a, 20e18, 20e18))));
            sum[1] += _fill(one(intentOf(terms(b, 10e18, aAave, 20e18, 20e18))));
            sum[2] += _fill(one(intentOf(terms(aAave, 10e24, b, 30e18, 20e18))));
            Intent memory firstOrder = intentOf(terms(b, 10e18, a, 20e18, 20e18));
            Intent memory secondOrder = intentOf(terms(a, 21e18, b, 10e18, 10e18));
            sum[3] += _fill(two(firstOrder, secondOrder));
            sum[4] += _settle(0);
            sum[5] += _settle(1e18);
        }
        console.log("intent: fill, idle sell -> idle buy ", sum[0] / RUNS);
        console.log("intent: fill, idle sell -> Aave buy ", sum[1] / RUNS);
        console.log("intent: fill, Aave sell -> idle buy ", sum[2] / RUNS);
        console.log("intent: fill, two crossing intents  ", sum[3] / RUNS);
        console.log("rfq: settle, no fee (2 legs)        ", sum[4] / RUNS);
        console.log("rfq: settle, taker pays relayer     ", sum[5] / RUNS);
    }

    /// The intent fills alone (no RFQ in between), with and without a 10 bps fill fee in force.
    /// The first fee in each token pays the zero-to-nonzero stores of `accruedFees` and of the
    /// adapter's token balance (amortized over RUNS). gasleft() excludes refunds: without a fee
    /// the adapter's buy-token balance goes 0 -> buyAmount -> 0 in every fill (a 20k store,
    /// refunded only in a real transaction), with one it stays nonzero, so the fee-on figures
    /// come out lower; receipts (scripts/e2e.sh gas.txt) include refunds.
    function test_gas_intents_fee_off_on() public {
        uint256 snap = vm.snapshotState();
        uint256[4] memory off = _intentGas();
        vm.revertToState(snap);
        vm.prank(manager);
        intents.setFee(10);
        vm.warp(block.timestamp + 14 days);
        intents.activateFee();
        uint256[4] memory on = _intentGas();
        console.log("intent fill, idle -> idle: fee off / on", off[0], on[0]);
        console.log("intent fill, idle -> Aave: fee off / on", off[1], on[1]);
        console.log("intent fill, Aave -> idle: fee off / on", off[2], on[2]);
        console.log("intent fill, two crossing: fee off / on", off[3], on[3]);
    }
}
