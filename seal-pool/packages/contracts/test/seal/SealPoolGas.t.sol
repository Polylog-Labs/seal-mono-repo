// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { console } from "forge-std/Test.sol";
import { SealPoolBase } from "./SealPoolBase.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";

/// Gas per operation with the mock verifier: pool logic only (no proof verification).
/// Each figure is warm-pool steady state (not the first deposit of a position), measured
/// around the external call. Aave figures include the mock Aave pool, not the real one.
contract SealPoolGasTest is SealPoolBase {
    function setUp() public override {
        super.setUp();
        // Payees already exist (no 25k new-account surcharge on an ETH payout).
        vm.deal(recipient, 1);
        vm.deal(relayer, 1);
        // Warm every position and the tree so figures are steady-state.
        for (uint256 i = 0; i < 4; ++i) {
            depositEth(alice, 0.1 ether);
            depositToken(alice, 1e18, 0);
            depositToken(alice, 1e18, 1);
        }
    }

    function _measureTransact(
        string memory label,
        uint256 id,
        uint256 out,
        address to,
        uint256 fee,
        bool commit
    ) internal {
        TransactPV.Statement memory s = stmt(id, out);
        if (!commit) {
            depositEth(bob, 0.1 ether);
            s.root = pool.currentRoot();
        }
        TransactPV.Ctx memory c = ctxOf(to, relayer, fee);
        uint256[124] memory pv = pvOf(s, c);
        uint256 g = gasleft();
        send(pv, c);
        g -= gasleft();
        console.log(label, g);
    }

    function test_gas_profile() public {
        uint256 g;
        vm.startPrank(alice);
        g = gasleft();
        pool.deposit{ value: 0.1 ether }(address(0), 0.1 ether, digest(100), 0, bytes32(0));
        console.log("deposit ETH idle            ", g - gasleft());
        g = gasleft();
        pool.deposit(address(token), 1e18, digest(101), 0, bytes32(0));
        console.log("deposit ERC-20 idle         ", g - gasleft());
        g = gasleft();
        pool.deposit(address(token), 1e18, digest(102), 1, bytes32(0));
        console.log("deposit ERC-20 Aave (mock)  ", g - gasleft());
        vm.stopPrank();

        bytes32 pre = digest(103);
        g = gasleft();
        pool.noteCommitment(0, 1e18, pre);
        console.log("  of which: note commitment ", g - gasleft());

        depositEth(alice, 0.1 ether);
        g = gasleft();
        pool.commitRoot();
        console.log("commitRoot                  ", g - gasleft());

        _measureTransact("transact: transfer         ", 0, 0, address(0), 0, true);
        _measureTransact("transact: withdraw ETH     ", 0, 0.1 ether, recipient, 0.001 ether, true);
        _measureTransact(
            "transact: withdraw ERC-20  ", idOf(address(token), 0), 1e18, recipient, 1e15, true
        );
        _measureTransact(
            "transact: withdraw Aave    ",
            idOf(address(token), 1),
            pool.totalShares(idOf(address(token), 1)) / 4,
            recipient,
            1e15,
            true
        );
        _measureTransact("transact: transfer + commit", 0, 0, address(0), 0, false);
    }
}
