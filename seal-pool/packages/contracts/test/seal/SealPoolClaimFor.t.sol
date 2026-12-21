// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { SealPoolBase } from "./SealPoolBase.sol";
import { SealPool, IWETH } from "../../src/contracts/seal/pool/SealPool.sol";
import { IAaveV3 } from "../../src/contracts/seal/pool/IAaveV3.sol";
import { TransactPV } from "../../src/contracts/seal/verifiers/TransactPV.sol";
import { RevertingReceiver } from "./mocks/Receivers.sol";

/// A contract payee whose `receive` needs more than `BATCH_PAY_GAS` and that has no way to call
/// `claim`: a payment splitter, a forwarder or a delegated account with a heavy fallback.
contract HeavyReceiver {
    uint256[] internal log;

    receive() external payable {
        for (uint256 i; i < 5; ++i) {
            log.push(msg.value);
        }
    }
}

contract AlwaysRejects {
    receive() external payable {
        revert();
    }
}

/// Rejects ETH until opened. Once paid, tries to take its own credit again, by `claimFor` and by
/// `claim`, and `other`'s credit, and counts the attempts the pool's lock refused.
contract ReentrantClaimer {
    SealPool internal immutable pool;
    address internal immutable other;
    bool public open;
    uint256 public refused;

    constructor(SealPool pool_, address other_) {
        pool = pool_;
        other = other_;
    }

    function setOpen(bool open_) external {
        open = open_;
    }

    receive() external payable {
        require(open, "closed");
        reenter(abi.encodeCall(SealPool.claimFor, (address(this))));
        reenter(abi.encodeCall(SealPool.claim, ()));
        reenter(abi.encodeCall(SealPool.claimFor, (other)));
    }

    function reenter(bytes memory data) private {
        (bool success, bytes memory reason) = address(pool).call(data);
        if (!success && keccak256(reason) == keccak256(abi.encodePacked(SealPool.Reentrancy.selector))) {
            ++refused;
        }
    }
}

/// `claimFor` (#382): anyone pushes a payee's deferred ETH credit to it, with all the gas it needs.
contract SealPoolClaimForTest is SealPoolBase {
    /// A pool whose batch verifier is this test, so a test settles batch rows directly.
    SealPool internal batchPool;
    address internal anyone = makeAddr("anyone");

    function setUp() public override {
        super.setUp();
        batchPool = new SealPool(
            verifier,
            hasher,
            IAaveV3(address(aave)),
            IWETH(address(weth)),
            address(this),
            consolidationVerifier,
            manager
        );
        list(batchPool, address(0), 0);
    }

    /// Settle one batch row paying `amount` ETH to `payee`. A batch forwards only
    /// `BATCH_PAY_GAS`, and a failed push becomes `payee`'s credit.
    function batchPayout(address payee, uint256 amount) internal {
        vm.prank(alice);
        batchPool.deposit{ value: amount }(address(0), amount, digest(nonce++), 0, bytes32(0));
        TransactPV.Statement memory statement;
        statement.root = batchPool.commitRoot();
        statement.nullifiers[0] = digest(nonce++);
        statement.nullifiers[1] = digest(nonce++);
        statement.commitments[0] = digest(nonce++);
        statement.commitments[1] = digest(nonce++);
        statement.commitments[2] = digest(nonce++);
        statement.publicOut = amount;
        uint256 expiry = block.timestamp + 1 hours;
        SealPool.BatchSlot[] memory slots = new SealPool.BatchSlot[](1);
        slots[0] = SealPool.BatchSlot(payee, relayer, 0, keccak256("memo"), bytes32(0), expiry);
        TransactPV.Ctx memory context = TransactPV.Ctx(
            payee, relayer, 0, batchPool.BATCH_TAG(), keccak256("memo"), bytes32(0), expiry
        );
        uint256[76][] memory rows = new uint256[76][](1);
        rows[0] = TransactPV.encode(statement, address(batchPool), context);
        batchPool.settleVerified(bytes32(0), rows, slots);
    }

    /// The red-team case of #382: a batch payout to a contract whose `receive` needs more than
    /// `BATCH_PAY_GAS` stays in `pending`, and the contract cannot call `claim`. Anyone pushes it.
    function test_batch_eth_payout_to_a_heavy_contract_is_pushed_by_anyone() public {
        HeavyReceiver payee = new HeavyReceiver();
        batchPayout(address(payee), 1 ether);
        assertEq(batchPool.pending(address(payee)), 1 ether);
        assertEq(address(payee).balance, 0);
        uint256 held = address(batchPool).balance;

        vm.expectEmit(address(batchPool));
        emit SealPool.Claimed(address(payee), 1 ether);
        vm.prank(anyone);
        batchPool.claimFor(address(payee));
        assertEq(address(payee).balance, 1 ether);
        assertEq(batchPool.pending(address(payee)), 0);
        assertEq(address(batchPool).balance, held - 1 ether);
        assertEq(anyone.balance, 0, "the caller gets nothing");

        vm.expectRevert(SealPool.NothingToClaim.selector);
        vm.prank(anyone);
        batchPool.claimFor(address(payee));
    }

    function test_a_payee_that_always_reverts_keeps_its_credit() public {
        AlwaysRejects payee = new AlwaysRejects();
        batchPayout(address(payee), 1 ether);
        uint256 held = address(batchPool).balance;
        address[3] memory callers = [anyone, relayer, address(payee)];
        for (uint256 i; i < callers.length; ++i) {
            vm.expectRevert(SealPool.TransferFailed.selector);
            vm.prank(callers[i]);
            batchPool.claimFor(address(payee));
        }
        assertEq(batchPool.pending(address(payee)), 1 ether);
        assertEq(address(batchPool).balance, held);
        assertEq(address(payee).balance, 0);
    }

    /// Reentry from the payee, into `claimFor` or `claim`, for itself or for another payee,
    /// hits the pool's lock: the payee is paid once and the other credit stays.
    function test_reentry_through_the_payee_cannot_pay_twice() public {
        RevertingReceiver bystander = new RevertingReceiver();
        ReentrantClaimer payee = new ReentrantClaimer(pool, address(bystander));
        depositEth(alice, 3 ether);
        withdraw(0, 1 ether, address(payee), relayer, 0);
        withdraw(0, 1 ether, address(bystander), relayer, 0);
        assertEq(pool.pending(address(payee)), 1 ether);
        assertEq(pool.pending(address(bystander)), 1 ether);
        uint256 held = address(pool).balance;

        payee.setOpen(true);
        vm.prank(anyone);
        pool.claimFor(address(payee));
        assertEq(payee.refused(), 3, "every reentry is refused");
        assertEq(address(payee).balance, 1 ether);
        assertEq(pool.pending(address(payee)), 0);
        assertEq(pool.pending(address(bystander)), 1 ether);
        assertEq(address(pool).balance, held - 1 ether);
    }

    /// `claim` and `claimFor` take the same credit, once, whichever runs first.
    function test_claim_and_claim_for_share_one_credit() public {
        RevertingReceiver payee = new RevertingReceiver();
        depositEth(alice, 4 ether);
        withdraw(0, 1 ether, address(payee), relayer, 0);
        withdraw(0, 0.5 ether, address(payee), relayer, 0);
        assertEq(pool.pending(address(payee)), 1.5 ether, "credits add up");

        payee.setOpen(true);
        payee.claimFrom(pool);
        assertEq(address(payee).balance, 1.5 ether);
        vm.expectRevert(SealPool.NothingToClaim.selector);
        vm.prank(anyone);
        pool.claimFor(address(payee));

        payee.setOpen(false);
        withdraw(0, 1 ether, address(payee), relayer, 0);
        payee.setOpen(true);
        vm.prank(anyone);
        pool.claimFor(address(payee));
        assertEq(address(payee).balance, 2.5 ether);
        vm.expectRevert(SealPool.NothingToClaim.selector);
        payee.claimFrom(pool);

        // A payee can push its own credit too.
        payee.setOpen(false);
        withdraw(0, 1 ether, address(payee), relayer, 0);
        payee.setOpen(true);
        vm.prank(address(payee));
        pool.claimFor(address(payee));
        assertEq(address(payee).balance, 3.5 ether);
        assertEq(pool.pending(address(payee)), 0);
        assertEq(address(pool).balance, 0.5 ether);

        vm.expectRevert(SealPool.NothingToClaim.selector);
        pool.claimFor(address(0));
    }

    /// Whoever calls, only the payee is paid, only its own credit, and the call itself costs the
    /// caller no ETH.
    function testFuzz_claim_for_pays_only_the_payee(address caller, uint96 seed) public {
        uint256 amount = bound(seed, 1, 10 ether);
        RevertingReceiver payee = new RevertingReceiver();
        RevertingReceiver other = new RevertingReceiver();
        depositEth(alice, 2 * amount);
        withdraw(0, amount, address(payee), relayer, 0);
        withdraw(0, amount, address(other), relayer, 0);
        payee.setOpen(true);
        vm.assume(caller != address(payee) && caller != address(pool));
        uint256 callerBefore = caller.balance;

        vm.prank(caller);
        pool.claimFor(address(payee));
        assertEq(address(payee).balance, amount);
        assertEq(caller.balance, callerBefore);
        assertEq(pool.pending(address(payee)), 0);
        assertEq(pool.pending(address(other)), amount);
        assertEq(address(pool).balance, amount);
    }
}
