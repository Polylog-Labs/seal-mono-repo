// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {AaveForkDeployment} from "./AaveForkDeployment.sol";
import {SealPool} from "../../src/contracts/seal/pool/SealPool.sol";

/// Only proof generation runs outside Forge. The CLI gets fresh test notes, the pool's
/// published leaves and public transaction terms. No relayer, indexer or RPC is passed to it.
abstract contract AaveForkNotes is AaveForkDeployment {
    using SafeERC20 for IERC20;

    address internal alice = makeAddr("SEAL Aave fork depositor");
    address internal bob = makeAddr("SEAL Aave fork counterparty");
    address internal payee = makeAddr("SEAL Aave fork withdrawal address");
    address internal relay = makeAddr("SEAL Aave fork service");
    string private leaves;
    uint256 private serial;
    uint256 private cursor;

    struct Note {
        string path;
        bytes32 pre;
        bytes32 cm;
        uint256 id;
        uint256 shares;
    }

    struct Proof {
        bytes proof;
        uint256[76] pv;
        bytes32 nullifier;
        uint256 expiry;
        Note change;
    }

    // Reconstruct the tree exclusively from the same events a user can read from the chain.
    function _sync() internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory entry = logs[i];
            if (entry.emitter != address(pool)) continue;
            if (entry.topics[0] == SealPool.Deposit.selector) {
                uint256 index = abi.decode(entry.data, (uint256));
                assertEq(index, cursor++);
                vm.writeLine(leaves, string.concat(vm.toString(index), " ", vm.toString(entry.topics[2])));
            } else if (entry.topics[0] == SealPool.Transact.selector) {
                (bytes32 payment, bytes32 change, bytes32 fee, uint256 index) =
                    abi.decode(entry.data, (bytes32, bytes32, bytes32, uint256));
                assertEq(index, cursor);
                cursor += 3;
                vm.writeLine(
                    leaves,
                    string.concat(
                        vm.toString(index), " ", vm.toString(payment), " ", vm.toString(change), " ", vm.toString(fee)
                    )
                );
            }
        }
        assertEq(cursor, pool.nextIndex());
        vm.recordLogs();
    }

    function _blank() internal returns (Note memory note) {
        // Forge snapshots EVM state between test cases. Give the prover's files the same isolation.
        note.path = string.concat(
            work, vm.toString(block.chainid), "-", vm.toString(bytes32(msg.sig)), "-", vm.toString(++serial)
        );
        if (serial == 1) {
            leaves = string.concat(note.path, ".leaves");
            vm.writeFile(leaves, "");
            vm.recordLogs();
        }
        string[] memory args = new string[](4);
        args[0] = string.concat(work, "seal-stark");
        args[1] = "note";
        args[2] = "--out";
        args[3] = note.path;
        vm.ffi(args);
        note.pre = vm.parseJsonBytes32(vm.readFile(note.path), ".pre");
    }

    function _fund(Note memory note, uint256 id, uint256 shares) internal returns (Note memory) {
        note.id = id;
        note.shares = shares;
        string[] memory args = new string[](10);
        args[0] = string.concat(work, "seal-stark");
        args[1] = "deposit";
        args[2] = "--note";
        args[3] = note.path;
        args[4] = "--position";
        args[5] = vm.toString(bytes32(id));
        args[6] = "--shares";
        args[7] = vm.toString(shares);
        args[8] = "--out";
        args[9] = note.path;
        note.cm = vm.parseJsonBytes32(string(vm.ffi(args)), ".cm");
        return note;
    }

    function _balance(address token, address owner) internal view returns (uint256) {
        return token == address(0) ? owner.balance : IERC20(token).balanceOf(owner);
    }

    function _deposit(address user, address token, uint256 amount, uint256 mode) internal returns (Note memory note) {
        note = _blank();
        uint256 id = pool.positionId(token, mode);
        uint256 quoted = pool.previewDeposit(token, mode, amount);
        uint256 previous = pool.totalShares(id);
        uint256 idleBefore = _balance(token, address(pool));
        if (token == address(0)) {
            vm.deal(user, amount + 1 ether);
        } else {
            deal(token, user, amount);
            vm.prank(user);
            IERC20(token).forceApprove(address(pool), amount);
        }
        uint256 before = _balance(token, user);
        vm.prank(user);
        (bytes32 cm, uint256 shares) =
            pool.deposit{value: token == address(0) ? amount : 0}(token, amount, note.pre, mode, bytes32(0));
        assertEq(_balance(token, user), before - amount);
        assertEq(shares, quoted);
        assertEq(_balance(token, address(pool)), idleBefore + (mode == 0 ? amount : 0));
        assertEq(pool.totalShares(id), previous + shares);
        if (mode == 0) {
            assertEq(shares, amount);
        } else {
            address reserve = token == address(0) ? weth : token;
            assertEq(IERC20(reserve).allowance(address(pool), address(aave)), 0);
            assertGt(IERC20(pool.aTokenOf(reserve)).balanceOf(address(pool)), 0);
            assertApproxEqAbs(pool.previewRedeem(id, shares), amount, 3);
        }
        _sync();
        note = _fund(note, id, shares);
        assertEq(note.cm, cm);
    }

    function _provePublic(
        Note memory note,
        address recipient,
        bytes32 action,
        uint256 expiry,
        uint256 fee
    ) internal returns (Proof memory) {
        Note memory noPayment;
        return _prove(note, noPayment, recipient, action, expiry, fee);
    }

    /// Private payments may return change. Public withdrawals spend the full note.
    function _prove(
        Note memory note,
        Note memory payment,
        address recipient,
        bytes32 action,
        uint256 expiry,
        uint256 fee
    ) internal returns (Proof memory proof) {
        bool send = payment.pre != bytes32(0);
        bool change = send && payment.shares < note.shares;
        string[] memory args = new string[](change ? 28 : send ? 26 : 22);
        args[0] = string.concat(work, "seal-stark");
        args[1] = "transact";
        args[2] = "--in";
        args[3] = note.path;
        args[4] = "--leaves";
        args[5] = leaves;
        args[6] = "--chain-id";
        args[7] = vm.toString(block.chainid);
        args[8] = "--pool";
        args[9] = vm.toString(address(pool));
        args[10] = "--expiry";
        args[11] = vm.toString(expiry);
        args[12] = "--recipient";
        args[13] = vm.toString(recipient);
        args[14] = "--action-hash";
        args[15] = vm.toString(action);
        args[16] = "--fee";
        args[17] = vm.toString(fee);
        args[18] = "--relayer";
        args[19] = vm.toString(fee == 0 ? address(0) : relay);
        args[20] = "--public-out";
        args[21] = vm.toString(send ? 0 : note.shares);
        if (send) {
            args[22] = "--to-pre";
            args[23] = vm.toString(payment.pre);
            args[24] = "--to-shares";
            args[25] = vm.toString(payment.shares);
        }
        if (change) {
            args[26] = "--change-out";
            args[27] = string.concat(note.path, ".change");
        }
        string memory result = string(vm.ffi(args));
        uint256[] memory pv = vm.parseJsonUintArray(result, ".pv");
        assertEq(pv.length, 76);
        proof.pv = abi.decode(abi.encodePacked(pv), (uint256[76]));
        proof.proof = vm.parseJsonBytes(result, ".proof");
        proof.nullifier = vm.parseJsonBytes32(result, ".nf[0]");
        proof.expiry = expiry;
        if (change) {
            string memory saved = vm.readFile(args[27]);
            proof.change = Note({
                path: args[27],
                pre: vm.parseJsonBytes32(saved, ".pre"),
                cm: vm.parseJsonBytes32(saved, ".cm"),
                id: note.id,
                shares: vm.parseJsonUint(saved, ".shares")
            });
            assertEq(proof.change.shares, note.shares - payment.shares);
        }
        // Proof generation only reads the tree. A user can explicitly commit a long-lived root.
        assertEq(vm.parseJsonBytes32(result, ".root"), pool.currentRoot());
        assertFalse(pool.nullifierSpent(proof.nullifier));
    }

    function _submit(address user, Proof memory proof, address recipient, uint256 fee) internal {
        _transact(user, proof, recipient, fee);
        assertTrue(pool.nullifierSpent(proof.nullifier));
        _sync();
    }

    function _transact(address user, Proof memory proof, address recipient, uint256 fee) internal {
        vm.prank(user);
        pool.transact(
            proof.proof,
            proof.pv,
            recipient,
            fee == 0 ? address(0) : relay,
            fee,
            bytes32(0),
            bytes32(0),
            bytes32(0),
            proof.expiry
        );
    }

    function _withdraw(
        Note memory note,
        address user,
        address token,
        address recipient
    ) internal returns (uint256 paid) {
        Proof memory proof = _provePublic(note, recipient, 0, vm.getBlockTimestamp() + 1 days, 0);
        uint256 expected = pool.previewRedeem(note.id, note.shares);
        uint256 supply = pool.totalShares(note.id);
        uint256 before = _balance(token, recipient);
        _submit(user, proof, recipient, 0);
        paid = _balance(token, recipient) - before;
        assertGt(paid, 0);
        assertEq(paid, expected);
        assertEq(pool.totalShares(note.id), supply - note.shares);
    }
}
