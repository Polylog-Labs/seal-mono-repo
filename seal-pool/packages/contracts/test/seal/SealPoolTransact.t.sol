// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { SealPoolBase } from "./SealPoolBase.sol";
import { SealPool, IWETH } from "../../src/contracts/seal/pool/SealPool.sol";
import { IAaveV3 } from "../../src/contracts/seal/pool/IAaveV3.sol";
import { ITransactVerifier } from "../../src/contracts/seal/verifiers/ITransactVerifier.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";
import { MockTransactVerifier, FalseTransactVerifier } from "./mocks/MockTransactVerifier.sol";
import { RevertingReceiver, ReentrantReceiver } from "./mocks/Receivers.sol";

contract SealPoolTransactTest is SealPoolBase {
    function test_withdraw_eth_relayed() public {
        depositEth(alice, 1 ether);
        TransactPV.Statement memory s = stmt(0, 1 ether);
        TransactPV.Ctx memory c = ctxOf(recipient, relayer, 0.01 ether);
        uint256[76] memory pv = pvOf(s, c);
        vm.expectCall(address(verifier), abi.encodeCall(ITransactVerifier.verify, (hex"", pv)));
        vm.expectEmit(address(pool));
        emit SealPool.Transact(
            s.nullifiers[0], s.nullifiers[1], s.commitments[0], s.commitments[1], s.commitments[2], 1, c.memoHash, c.hint
        );
        vm.prank(bob);
        send(pv, c);
        assertEq(recipient.balance, 0.99 ether);
        assertEq(relayer.balance, 0.01 ether);
        assertEq(address(pool).balance, 0);
        assertTrue(pool.nullifierSpent(s.nullifiers[0]));
        assertTrue(pool.nullifierSpent(s.nullifiers[1]));
        assertEq(pool.nextIndex(), 4, "all three outputs inserted");
        assertEq(pool.totalShares(0), 0);
    }

    function test_relayer_zero_pays_sender() public {
        depositEth(alice, 1 ether);
        TransactPV.Ctx memory c = ctxOf(recipient, address(0), 0.1 ether);
        uint256[76] memory pv = pvOf(stmt(0, 1 ether), c);
        vm.prank(bob);
        send(pv, c);
        assertEq(recipient.balance, 0.9 ether);
        assertEq(bob.balance, 100.1 ether);
    }

    function test_withdraw_erc20_idle() public {
        uint256 id = idOf(address(token), 0);
        depositToken(alice, 10e18, 0);
        withdraw(id, 4e18, recipient, relayer, 1e18);
        assertEq(token.balanceOf(recipient), 3e18);
        assertEq(token.balanceOf(relayer), 1e18);
        assertEq(pool.totalShares(id), 6e18);
        assertEq(token.balanceOf(address(pool)), 6e18);
    }

    function test_withdraw_aave() public {
        uint256 id = idOf(address(token), 1);
        uint256 shares = depositToken(alice, 10e18, 1);
        assertEq(pool.previewRedeem(id, shares), 10e18);
        withdraw(id, shares, recipient, relayer, 1e18);
        assertEq(token.balanceOf(recipient), 9e18);
        assertEq(token.balanceOf(relayer), 1e18);
        assertEq(pool.totalShares(id), 0);
        assertEq(aToken.balanceOf(address(pool)), 0);
    }

    function test_transfer_moves_nothing() public {
        depositEth(alice, 1 ether);
        uint256 before = pool.nextIndex();
        withdraw(0, 0, address(0), address(0), 0);
        assertEq(pool.nextIndex(), before + 3);
        assertEq(address(pool).balance, 1 ether);
    }

    function test_transfer_rejects_fee_or_asset_without_output() public {
        depositEth(alice, 1 ether);
        TransactPV.Ctx memory c = ctxOf(address(0), relayer, 1);
        uint256[76] memory pv = pvOf(stmt(0, 0), c);
        vm.expectRevert(SealPool.FeeTooHigh.selector);
        send(pv, c);
        c = ctxOf(address(0), relayer, 0);
        TransactPV.Statement memory s = stmt(0, 0);
        s.pubPositionId = idOf(address(token), 0);
        pv = pvOf(s, c);
        vm.expectRevert(SealPool.PublicAssetWithoutOutput.selector);
        send(pv, c);
    }

    /// A relayed transfer: publicOut = fee, nothing to the recipient.
    function test_relayed_transfer() public {
        uint256 id = idOf(address(token), 0);
        depositToken(alice, 10e18, 0);
        withdraw(id, 1e15, address(0), relayer, 1e15);
        assertEq(token.balanceOf(relayer), 1e15);
    }

    function test_zero_recipient_with_net_rejected() public {
        depositEth(alice, 1 ether);
        TransactPV.Ctx memory c = ctxOf(address(0), relayer, 0);
        uint256[76] memory pv = pvOf(stmt(0, 1 ether), c);
        vm.expectRevert(SealPool.ZeroRecipient.selector);
        send(pv, c);
    }

    function test_fee_above_assets_rejected() public {
        depositEth(alice, 1 ether);
        TransactPV.Ctx memory c = ctxOf(recipient, relayer, 1 ether + 1);
        uint256[76] memory pv = pvOf(stmt(0, 1 ether), c);
        vm.expectRevert(SealPool.FeeTooHigh.selector);
        send(pv, c);
    }

    function test_shares_above_supply_rejected() public {
        depositEth(alice, 1 ether);
        TransactPV.Ctx memory c = ctxOf(recipient, relayer, 0);
        uint256[76] memory pv = pvOf(stmt(0, 1 ether + 1), c);
        vm.expectRevert(SealPool.SharesExceedSupply.selector);
        send(pv, c);
    }

    function test_double_spend() public {
        depositEth(alice, 2 ether);
        TransactPV.Statement memory s = stmt(0, 1 ether);
        TransactPV.Ctx memory c = ctxOf(recipient, relayer, 0);
        send(pvOf(s, c), c);
        // Same pair again.
        uint256[76] memory pv = pvOf(s, c);
        vm.expectRevert(SealPool.AlreadySpent.selector);
        send(pv, c);
        // One spent nullifier in either slot of a fresh proof.
        TransactPV.Statement memory t = stmt(0, 1 ether);
        t.nullifiers[0] = s.nullifiers[1];
        pv = pvOf(t, c);
        vm.expectRevert(SealPool.AlreadySpent.selector);
        send(pv, c);
        t = stmt(0, 1 ether);
        t.nullifiers[1] = s.nullifiers[0];
        pv = pvOf(t, c);
        vm.expectRevert(SealPool.AlreadySpent.selector);
        send(pv, c);
    }

    function test_same_nullifier_twice_in_one_proof() public {
        depositEth(alice, 1 ether);
        TransactPV.Statement memory s = stmt(0, 1 ether);
        s.nullifiers[1] = s.nullifiers[0];
        TransactPV.Ctx memory c = ctxOf(recipient, relayer, 0);
        uint256[76] memory pv = pvOf(s, c);
        vm.expectRevert(SealPool.DuplicateNullifier.selector);
        send(pv, c);
    }

    function test_refund_waits_for_root_age_and_excludes_claim() public {
        depositEth(alice, 1 ether);
        TransactPV.Statement memory spend = stmt(0, 0);
        uint256 eligible = pool.rootTime(spend.root) + pool.REFUND_DELAY();
        TransactPV.Ctx memory context = ctxOf(address(0), address(0), 0);
        context.expiry = eligible + 1;
        uint256[76] memory claim = pvOf(spend, context);
        spend.refund = true;
        uint256[76] memory refund = pvOf(spend, context);

        vm.warp(eligible - 1);
        vm.expectRevert(SealPool.RefundTooEarly.selector);
        send(refund, context);
        assertFalse(pool.nullifierSpent(spend.nullifiers[0]));

        vm.warp(eligible);
        send(refund, context);
        assertTrue(pool.nullifierSpent(spend.nullifiers[0]));
        vm.expectRevert(SealPool.AlreadySpent.selector);
        send(claim, context);
    }

    function test_unknown_root() public {
        depositEth(alice, 1 ether);
        TransactPV.Statement memory s = stmt(0, 1 ether);
        s.root = digest(999);
        TransactPV.Ctx memory c = ctxOf(recipient, relayer, 0);
        uint256[76] memory pv = pvOf(s, c);
        vm.expectRevert(SealPool.UnknownRoot.selector);
        send(pv, c);
    }

    /// A proof against the current, uncommitted tree commits it; old roots stay valid.
    function test_root_auto_commit_and_old_roots() public {
        depositEth(alice, 1 ether);
        bytes32 old = pool.commitRoot();
        depositEth(alice, 1 ether);
        bytes32 cur = pool.currentRoot();
        assertFalse(pool.knownRoot(cur));
        TransactPV.Statement memory s = stmt(0, 1 ether);
        // stmt committed it; undo that to exercise the auto-commit path.
        s.root = cur;
        vm.store(address(pool), keccak256(abi.encode(cur, uint256(33))), bytes32(0));
        assertFalse(pool.knownRoot(cur), "slot of knownRoot");
        TransactPV.Ctx memory c = ctxOf(recipient, relayer, 0);
        send(pvOf(s, c), c);
        assertTrue(pool.knownRoot(cur));
        s = stmt(0, 1 ether);
        s.root = old;
        send(pvOf(s, c), c);
        assertEq(recipient.balance, 2 ether);
    }

    function test_wrong_ctx_each_field() public {
        depositEth(alice, 1 ether);
        TransactPV.Statement memory s = stmt(0, 1 ether);
        TransactPV.Ctx memory c = ctxOf(recipient, relayer, 0.1 ether);
        uint256[76] memory pv = pvOf(s, c);
        for (uint256 f = 0; f < 6; ++f) {
            TransactPV.Ctx memory d = ctxOf(recipient, relayer, 0.1 ether);
            if (f == 0) d.recipient = bob;
            if (f == 1) d.relayer = bob;
            if (f == 2) d.fee = 0.2 ether;
            if (f == 3) d.memoHash = keccak256("other memo");
            if (f == 4) d.expiry = c.expiry + 1;
            if (f == 5) d.hint = keccak256("changed hint");
            vm.expectRevert(SealPool.ContextMismatch.selector);
            send(pv, d);
        }
        // Another chain.
        vm.chainId(block.chainid + 1);
        vm.expectRevert(SealPool.ContextMismatch.selector);
        send(pv, c);
        vm.chainId(block.chainid - 1);
        // Another pool: ctx built for a different pool address.
        uint256[76] memory other = TransactPV.encode(s, address(0xbeef), c);
        vm.expectRevert(SealPool.ContextMismatch.selector);
        send(other, c);
        // The right one passes.
        send(pv, c);
    }

    function test_action_hash_unsupported() public {
        depositEth(alice, 1 ether);
        TransactPV.Ctx memory c = ctxOf(recipient, relayer, 0);
        c.actionHash = keccak256("swap");
        uint256[76] memory pv = pvOf(stmt(0, 1 ether), c);
        vm.expectRevert(SealPool.ActionUnsupported.selector);
        send(pv, c);
    }

    function test_expiry() public {
        depositEth(alice, 1 ether);
        TransactPV.Ctx memory c = ctxOf(recipient, relayer, 0);
        uint256[76] memory pv = pvOf(stmt(0, 1 ether), c);
        vm.warp(c.expiry + 1);
        vm.expectRevert(SealPool.Expired.selector);
        send(pv, c);
        vm.warp(c.expiry);
        send(pv, c);
    }

    function test_bad_proof() public {
        depositEth(alice, 1 ether);
        TransactPV.Ctx memory c = ctxOf(recipient, relayer, 0);
        uint256[76] memory pv = pvOf(stmt(0, 1 ether), c);
        verifier.setAccept(false);
        vm.expectRevert(abi.encodeWithSelector(MockTransactVerifier.VerifyFailed.selector, 0));
        send(pv, c);
        SealPool p = new SealPool(
            new FalseTransactVerifier(),
            hasher,
            IAaveV3(address(0)),
            IWETH(address(0)),
            NO_BATCH,
            NO_CONSOLIDATE,
            manager
        );
        list(p, address(0), 0);
        vm.prank(alice);
        p.deposit{ value: 1 ether }(address(0), 1 ether, digest(1), 0, bytes32(0));
        TransactPV.Statement memory s = stmt(0, 1 ether);
        s.root = p.commitRoot();
        pv = TransactPV.encode(s, address(p), c);
        vm.expectRevert(SealPool.InvalidProof.selector);
        p.transact(
            hex"", pv, c.recipient, c.relayer, c.fee, c.actionHash, c.memoHash, c.hint, c.expiry
        );
    }

    function test_non_canonical_values() public {
        depositEth(alice, 1 ether);
        TransactPV.Ctx memory c = ctxOf(recipient, relayer, 0);
        uint256[76] memory pv = pvOf(stmt(0, 1 ether), c);
        pv[TransactPV.CM_OUT] = TransactPV.P;
        vm.expectRevert(
            abi.encodeWithSelector(TransactPV.NonCanonicalValue.selector, TransactPV.CM_OUT)
        );
        send(pv, c);
    }

    function test_eth_payout_deferred_and_claimed() public {
        RevertingReceiver rr = new RevertingReceiver();
        depositEth(alice, 1 ether);
        withdraw(0, 1 ether, address(rr), relayer, 0.1 ether);
        assertEq(pool.pending(address(rr)), 0.9 ether);
        assertEq(relayer.balance, 0.1 ether);
        vm.expectRevert(SealPool.TransferFailed.selector);
        rr.claimFrom(pool);
        rr.setOpen(true);
        rr.claimFrom(pool);
        assertEq(address(rr).balance, 0.9 ether);
        vm.expectRevert(SealPool.NothingToClaim.selector);
        rr.claimFrom(pool);
    }

    /// Compare the two payees' balances and credits to the independent fee split
    /// after each withdrawal and intervening claim, including coincident payees.
    function testFuzz_eth_credit_history(uint32 flags, uint64[4] memory fees) public {
        RevertingReceiver holder = new RevertingReceiver();
        RevertingReceiver operator = new RevertingReceiver();
        depositEth(alice, fees.length * 1 ether);
        uint256 operatorDue;
        for (uint256 i; i < fees.length; ++i) {
            uint256 fee = bound(fees[i], 0, 1 ether);
            bool same = flags & 1 != 0;
            holder.setOpen(flags & 2 != 0);
            operator.setOpen(flags & 4 != 0);
            withdraw(0, 1 ether, address(holder), same ? address(holder) : address(operator), fee);
            if (!same) operatorDue += fee;
            if (flags & 8 != 0) tryClaim(holder);
            if (flags & 16 != 0) tryClaim(operator);
            uint256 redeemed = (i + 1) * 1 ether;
            assertEq(address(holder).balance + pool.pending(address(holder)), redeemed - operatorDue);
            assertEq(address(operator).balance + pool.pending(address(operator)), operatorDue);
            assertEq(
                address(pool).balance,
                fees.length * 1 ether - redeemed + pool.pending(address(holder)) + pool.pending(address(operator))
            );
            flags >>= 5;
        }
        holder.setOpen(true);
        operator.setOpen(true);
        tryClaim(holder);
        tryClaim(operator);
        assertEq(address(operator).balance, operatorDue);
        assertEq(address(holder).balance, fees.length * 1 ether - operatorDue);
        assertEq(address(pool).balance, 0);
    }

    function tryClaim(RevertingReceiver receiver) internal {
        uint256 due = pool.pending(address(receiver));
        bool accepts = receiver.open();
        uint256 before = address(receiver).balance;
        if (due == 0) vm.expectRevert(SealPool.NothingToClaim.selector);
        else if (!accepts) vm.expectRevert(SealPool.TransferFailed.selector);
        receiver.claimFrom(pool);
        assertEq(pool.pending(address(receiver)), accepts ? 0 : due);
        assertEq(address(receiver).balance, before + (accepts ? due : 0));
    }

    function test_reentrancy_blocked() public {
        ReentrantReceiver rr = new ReentrantReceiver(pool);
        depositEth(alice, 1 ether);
        withdraw(0, 1 ether, address(rr), relayer, 0);
        assertEq(rr.reason(), SealPool.Reentrancy.selector);
        assertEq(address(rr).balance, 1 ether);
    }

    function test_aave_failure_reverts_payout() public {
        uint256 id = idOf(address(token), 1);
        uint256 shares = depositToken(alice, 10e18, 1);
        aave.setPaused(true);
        TransactPV.Statement memory s = stmt(id, shares);
        TransactPV.Ctx memory c = ctxOf(recipient, relayer, 0);
        uint256[76] memory pv = pvOf(s, c);
        vm.expectRevert("paused");
        send(pv, c);
        assertFalse(pool.nullifierSpent(s.nullifiers[0]));
        aave.setPaused(false);
        send(pv, c);
        assertEq(token.balanceOf(recipient), 10e18);
    }

    /// An Aave payout from a pool deployed without Aave cannot happen (no such shares), and an
    /// unknown mode in pubAsset is refused.
    function test_unknown_mode_in_pub_asset() public {
        depositEth(alice, 1 ether);
        TransactPV.Ctx memory c = ctxOf(recipient, relayer, 0);
        uint256[76] memory pv = pvOf(stmt(uint256(2) << 160, 1), c);
        vm.expectRevert(SealPool.SharesExceedSupply.selector);
        send(pv, c);
    }
}
