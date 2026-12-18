// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { Test, Vm, console } from "forge-std/Test.sol";
import { SealPool } from "../../src/contracts/seal/pool/SealPool.sol";
import { TransactVerifierP100T } from "../../src/contracts/seal/verifiers/TransactVerifierP100T.sol";
import { TransactP100TData } from "../../src/contracts/seal/verifiers/generated/TransactP100TData.sol";
import { IntentAdapter, IntentTerms, Intent } from "../../src/contracts/seal/adapters/IntentAdapter.sol";
import { RfqAdapter } from "../../src/contracts/seal/adapters/RfqAdapter.sol";
import { MockAavePool } from "./mocks/MockAave.sol";
import { MockERC20, MockWETH } from "./mocks/MockERC20.sol";

/// The `cool` cheatcode of Foundry 1.5.1. The package's pinned forge-std declares no `Vm.cool`.
interface VmCool {
    function cool(address target) external;
}

/// SealPool with the real TransactVerifierP100T and real ZK proofs (`seal-stark fixture-pool`, seeded):
/// deposits, a private transfer, a relayed withdraw by the recipient, an Aave withdraw with
/// yield, an intent fill and an RFQ settle. The proofs bind fixed addresses, so the pool, the
/// tokens and the adapters are deployed there (`deployCodeTo`).
///
/// Gas: each figure is the call's execution gas measured around the external call with the
/// touched accounts cooled (`vm.cool`), plus the transaction's intrinsic cost:
/// `max(21000 + 4·tokens + exec, 21000 + 10·tokens)` (EIP-7623), tokens = zero bytes + 4 ×
/// non-zero bytes of the calldata. `scripts/e2e.sh` measures the same flows on Anvil.
contract SealPoolRealTest is Test {
    uint256 internal constant E18 = 1e18;

    string internal json;
    SealPool internal pool;
    TransactVerifierP100T internal verifier;
    MockAavePool internal aave;
    MockWETH internal weth;
    MockERC20 internal token;
    MockERC20 internal tokenB;
    IntentAdapter internal intents;
    RfqAdapter internal rfq;
    address internal hasher;
    address internal data;

    address internal bob;
    address internal relayer;
    address internal alice;
    address internal solver = makeAddr("solver");
    address internal settler = makeAddr("settler");

    uint256[5] internal depositGas;

    /// A proof and the arguments its ctx binds.
    struct Step {
        bytes proof;
        uint256[76] pv;
        address recipient;
        address relayer;
        uint256 fee;
        bytes32 actionHash;
        bytes32 memoHash;
        bytes32 hint;
        uint256 expiry;
    }

    function setUp() public {
        json = vm.readFile("test/fixtures/seal/pool-real-p100t.json");
        assertEq(vm.parseJsonUint(json, ".chainId"), block.chainid, "chain id");
        vm.warp(vm.parseJsonUint(json, ".now"));
        bob = vm.parseJsonAddress(json, ".bob");
        relayer = vm.parseJsonAddress(json, ".relayer");
        alice = vm.parseJsonAddress(json, ".alice");
        // Payees exist already (no new-account surcharge on their first payout).
        vm.deal(bob, 1);
        vm.deal(relayer, 1);
        vm.deal(alice, 1);

        data = address(new TransactP100TData());
        verifier = new TransactVerifierP100T(data);
        hasher = deployCode("Poseidon1KB16.sol:Poseidon1KB16");
        aave = new MockAavePool();
        weth = new MockWETH();
        deployCodeTo("test/seal/mocks/MockERC20.sol:MockERC20", vm.parseJsonAddress(json, ".token"));
        deployCodeTo("test/seal/mocks/MockERC20.sol:MockERC20", vm.parseJsonAddress(json, ".tokenB"));
        token = MockERC20(vm.parseJsonAddress(json, ".token"));
        tokenB = MockERC20(vm.parseJsonAddress(json, ".tokenB"));
        aave.listReserve(address(token));
        aave.listReserve(address(weth));
        address p = vm.parseJsonAddress(json, ".pool");
        // No batch root verifier (fifth argument): the direct path only.
        deployCodeTo(
            "SealPool.sol:SealPool",
            abi.encode(verifier, hasher, aave, weth, address(0), address(0), address(this)),
            p
        );
        pool = SealPool(payable(p));
        // This test is the pool manager: it lists every position the fixture uses.
        pool.registerPosition(address(0), 0);
        pool.registerPosition(address(0), 1);
        pool.registerPosition(address(token), 0);
        pool.registerPosition(address(token), 1);
        pool.registerPosition(address(tokenB), 0);
        address ia = vm.parseJsonAddress(json, ".intents");
        deployCodeTo("IntentAdapter.sol:IntentAdapter", abi.encode(pool), ia);
        intents = IntentAdapter(payable(ia));
        address ra = vm.parseJsonAddress(json, ".rfq");
        deployCodeTo("RfqAdapter.sol:RfqAdapter", abi.encode(pool), ra);
        rfq = RfqAdapter(ra);

        token.mint(address(this), 1e30);
        tokenB.mint(address(this), 1e30);
        token.approve(address(pool), type(uint256).max);
        tokenB.approve(address(pool), type(uint256).max);
        for (uint256 i = 0; i < 5; ++i) {
            string memory k = string.concat(".deposits[", vm.toString(i), "]");
            address asset = vm.parseJsonAddress(json, string.concat(k, ".token"));
            uint256 mode = vm.parseJsonUint(json, string.concat(k, ".mode"));
            uint256 amount = vm.parseJsonUint(json, string.concat(k, ".amount"));
            bytes32 precommitment = vm.parseJsonBytes32(json, string.concat(k, ".pre"));
            uint256 gasBefore = gasleft();
            (bytes32 commitment, uint256 shares) = pool.deposit{ value: asset == address(0) ? amount : 0 }(
                asset, amount, precommitment, mode, bytes32(0)
            );
            depositGas[i] = gasBefore - gasleft();
            assertEq(commitment, vm.parseJsonBytes32(json, string.concat(k, ".cm")), "deposit cm");
            assertEq(shares, vm.parseJsonUint(json, string.concat(k, ".shares")), "shares");
        }
        assertEq(pool.currentRoot(), vm.parseJsonBytes32(json, ".root0"), "root after deposits");
    }

    // ---------------------------------------------------------------- fixture

    function step(string memory name) internal view returns (Step memory transaction) {
        string memory k = string.concat(".", name, ".");
        transaction.proof = vm.parseJsonBytes(json, string.concat(k, "proof"));
        uint256[] memory a = vm.parseJsonUintArray(json, string.concat(k, "pv"));
        require(a.length == 76, "pv length");
        for (uint256 i = 0; i < 76; ++i) {
            transaction.pv[i] = a[i];
        }
        transaction.recipient = vm.parseJsonAddress(json, string.concat(k, "recipient"));
        transaction.relayer = vm.parseJsonAddress(json, string.concat(k, "relayer"));
        transaction.fee = vm.parseJsonUint(json, string.concat(k, "fee"));
        transaction.actionHash = vm.parseJsonBytes32(json, string.concat(k, "actionHash"));
        transaction.hint = vm.parseJsonBytes32(json, string.concat(k, "hint"));
        transaction.memoHash = vm.parseJsonBytes32(json, string.concat(k, "memoHash"));
        transaction.expiry = vm.parseJsonUint(json, string.concat(k, "expiry"));
    }

    function fixtureNullifier(string memory name, uint256 i) internal view returns (bytes32) {
        return vm.parseJsonBytes32(json, string.concat(".", name, ".nf[", vm.toString(i), "]"));
    }

    function transactCall(Step memory transaction) internal view returns (bytes memory) {
        return abi.encodeCall(
            pool.transact,
            (
                transaction.proof,
                transaction.pv,
                transaction.recipient,
                transaction.relayer,
                transaction.fee,
                transaction.actionHash,
                transaction.memoHash,
                transaction.hint,
                transaction.expiry
            )
        );
    }

    function terms() internal view returns (IntentTerms memory orderTerms) {
        bytes32[] memory w = vm.parseJsonBytes32Array(json, ".intent.terms");
        orderTerms.sellPosition = uint256(w[0]);
        orderTerms.sellShares = uint128(uint256(w[1]));
        orderTerms.buyPosition = uint256(w[2]);
        orderTerms.startAmount = uint128(uint256(w[3]));
        orderTerms.endAmount = uint128(uint256(w[4]));
        orderTerms.auctionStart = uint64(uint256(w[5]));
        orderTerms.auctionEnd = uint64(uint256(w[6]));
        orderTerms.expiresAt = uint64(uint256(w[7]));
        orderTerms.receivePrecommitment = w[8];
        orderTerms.nonce = w[9];
    }

    function intentList() internal view returns (Intent[] memory list) {
        Step memory transaction = step("intent");
        list = new Intent[](1);
        list[0] = Intent({
            terms: terms(),
            proof: transaction.proof,
            pv: transaction.pv,
            memoHash: transaction.memoHash,
            hint: transaction.hint
        });
    }

    function leg(string memory name) internal view returns (RfqAdapter.Leg memory tradeLeg) {
        Step memory transaction = step(name);
        tradeLeg = RfqAdapter.Leg({
            proof: transaction.proof,
            pv: transaction.pv,
            relayer: transaction.relayer,
            fee: transaction.fee,
            memoHash: transaction.memoHash,
            hint: transaction.hint
        });
    }

    function rfqTerms() internal view returns (RfqAdapter.Terms memory trade) {
        trade.makerNote = vm.parseJsonBytes32(json, ".rfqMaker.makerNote");
        trade.takerNote = vm.parseJsonBytes32(json, ".rfqMaker.takerNote");
        trade.deadline = vm.parseJsonUint(json, ".rfqMaker.deadline");
        trade.nonce = vm.parseJsonBytes32(json, ".rfqMaker.nonce");
    }

    // ---------------------------------------------------------------- gas

    /// `max(21000 + 4·tokens + exec, 21000 + 10·tokens)`.
    function txGas(bytes memory cdata, uint256 exec) internal pure returns (uint256) {
        uint256 zeros;
        for (uint256 i = 0; i < cdata.length; ++i) {
            if (cdata[i] == 0) zeros++;
        }
        uint256 tokens = zeros + 4 * (cdata.length - zeros);
        uint256 standard = 21_000 + 4 * tokens + exec;
        uint256 floor = 21_000 + 10 * tokens;
        return standard > floor ? standard : floor;
    }

    /// Calls `target` from `from` with every touched account cold; reverts with the call's
    /// error. Returns the transaction gas and logs it with the execution gas.
    function run(
        string memory label,
        address from,
        address target,
        uint256 value,
        bytes memory cdata
    ) internal returns (uint256 total) {
        address[14] memory touched = [
            address(pool),
            address(verifier),
            verifier.OOD(),
            data,
            hasher,
            address(weth),
            bob,
            relayer,
            alice,
            address(token),
            address(tokenB),
            address(aave),
            address(intents),
            address(rfq)
        ];
        for (uint256 i = 0; i < touched.length; ++i) {
            VmCool(address(vm)).cool(touched[i]);
        }
        vm.prank(from);
        uint256 g = gasleft();
        (bool ok, bytes memory ret) = target.call{ value: value }(cdata);
        uint256 exec = g - gasleft();
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
        total = txGas(cdata, exec);
        console.log(label);
        console.log("    calldata bytes", cdata.length, "exec", exec);
        console.log("    tx gas", total);
    }

    // ---------------------------------------------------------------- flows

    function doTransfer() internal returns (uint256) {
        pool.commitRoot();
        return run(
            "transfer (self-submitted, nothing public)",
            alice,
            address(pool),
            0,
            transactCall(step("transfer"))
        );
    }

    function doWithdraw() internal returns (uint256) {
        pool.commitRoot();
        return run(
            "withdraw (relayed, fee to the relayer)",
            relayer,
            address(pool),
            0,
            transactCall(step("withdraw"))
        );
    }

    function test_transfer() public {
        uint256 before = token.balanceOf(address(pool));
        doTransfer();
        assertTrue(pool.nullifierSpent(fixtureNullifier("transfer", 0)), "nf0");
        assertTrue(pool.nullifierSpent(fixtureNullifier("transfer", 1)), "nf1 (dummy)");
        assertEq(pool.nextIndex(), 8, "three leaves appended");
        assertEq(token.balanceOf(address(pool)), before, "no tokens moved");
    }

    function test_third_party_submits_relayed_withdraw() public {
        doTransfer();
        pool.commitRoot();
        address submitter = makeAddr("third-party submitter");
        assertNotEq(submitter, relayer);
        run("withdraw (third-party submitter)", submitter, address(pool), 0, transactCall(step("withdraw")));
        assertEq(token.balanceOf(bob), 195 * E18, "bob");
        assertEq(token.balanceOf(relayer), 5 * E18, "relayer fee");
        assertEq(token.balanceOf(submitter), 0, "submitter received no fee");
        assertTrue(pool.nullifierSpent(fixtureNullifier("withdraw", 0)), "nf0");
    }

    function test_aave_withdraw_pays_yield() public {
        // Interest: the reserve's index rises 10% and the borrowers' repayment lands in Aave.
        aave.setLiquidityIndex(address(token), 1.1e27);
        token.mint(address(aave), 50 * E18);
        pool.commitRoot();
        run(
            "withdraw Aave (all shares, 10% yield)",
            alice,
            address(pool),
            0,
            transactCall(step("aave"))
        );
        uint256 got = token.balanceOf(alice);
        assertGt(got, 500 * E18, "yield paid");
        assertApproxEqAbs(got, 550 * E18, 1e9, "deposit plus 10%");
    }

    function test_prepared_exit_after_transfer_and_yield() public {
        // Prepare once against the original five deposits. Both proofs use this root.
        bytes32 root = pool.commitRoot();
        uint256 committedAt = pool.rootTime(root);
        Step memory exit = step("aave");
        bytes memory prepared = transactCall(exit);
        uint256 id = pool.positionId(address(token), 1);
        uint256 shares = pool.totalShares(id);
        uint256 original = pool.previewRedeem(id, shares);
        assertEq(root, vm.parseJsonBytes32(json, ".aave.root"));
        assertEq(exit.fee, 0);

        // An unrelated private payment advances the tree before the holder submits.
        vm.warp(committedAt + 12);
        doTransfer();
        assertNotEq(pool.commitRoot(), root);
        assertEq(pool.rootTime(root), committedAt);
        assertEq(pool.nextIndex(), 8);
        aave.setLiquidityIndex(address(token), 1.1e27);
        token.mint(address(aave), 50 * E18);
        uint256 owed = pool.previewRedeem(id, shares);
        assertGt(owed, original);

        // The same calldata is valid through the deadline. Redemption uses the later price.
        uint256 before = token.balanceOf(alice);
        vm.warp(exit.expiry);
        run("prepared withdrawal at expiry", alice, address(pool), 0, prepared);
        assertEq(token.balanceOf(alice) - before, owed);
        assertEq(pool.totalShares(id), 0);
        assertEq(pool.nextIndex(), 11);
        assertEq(pool.rootTime(root), committedAt);
        assertTrue(pool.nullifierSpent(fixtureNullifier("aave", 0)));
        assertTrue(pool.nullifierSpent(fixtureNullifier("aave", 1)));
    }

    function test_prepared_exit_past_deadline_keeps_the_note() public {
        pool.commitRoot();
        Step memory transaction = step("aave");
        uint256 id = pool.positionId(address(token), 1);
        uint256 shares = pool.totalShares(id);
        vm.warp(transaction.expiry + 1);
        vm.expectRevert(SealPool.Expired.selector);
        pool.transact(
            transaction.proof,
            transaction.pv,
            transaction.recipient,
            transaction.relayer,
            transaction.fee,
            transaction.actionHash,
            transaction.memoHash,
            transaction.hint,
            transaction.expiry
        );
        assertEq(pool.totalShares(id), shares);
        assertEq(pool.nextIndex(), 5);
        assertFalse(pool.nullifierSpent(fixtureNullifier("aave", 0)));
        assertFalse(pool.nullifierSpent(fixtureNullifier("aave", 1)));
    }

    function test_intent_fill() public {
        IntentTerms memory orderTerms = terms();
        assertEq(
            intents.intentHash(orderTerms), vm.parseJsonBytes32(json, ".intent.intentHash"), "intentHash"
        );
        // Halfway through the auction: 0.3 → 0.2 ether, so 0.25 ether.
        vm.warp(uint256(orderTerms.auctionStart) + 500);
        uint256 price = 0.25 ether;
        Intent[] memory list = intentList();
        (, uint256 credit, uint256 quoted) = intents.validate(list[0]);
        assertEq(credit, price, "validate credit");
        assertEq(quoted, price, "validate price");
        vm.deal(solver, 1 ether);
        bytes32 commitment = pool.noteCommitment(0, price, orderTerms.receivePrecommitment);
        uint256 leaves = pool.nextIndex();
        pool.commitRoot();
        vm.recordLogs();
        run(
            "intent fill (sell 500 tokenA for ETH, solver pays)",
            solver,
            address(intents),
            price,
            abi.encodeCall(intents.fill, (list, ""))
        );
        assertEq(token.balanceOf(solver), 500 * E18, "solver got the sold tokens");
        assertEq(solver.balance, 1 ether - price, "solver paid the price");
        // Proof's three outputs, then the owner's bought note.
        assertEq(pool.nextIndex(), leaves + 4, "four leaves");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool found;
        for (uint256 i = 0; i < logs.length; ++i) {
            if (
                logs[i].emitter == address(intents)
                    && logs[i].topics[0] == IntentAdapter.IntentFilled.selector
            ) {
                (,,, uint256 credit_, uint256 fee, uint256 shares, bytes32 c) = abi.decode(
                    logs[i].data, (uint256, uint256, uint256, uint256, uint256, uint256, bytes32)
                );
                assertEq(credit_, price, "credit");
                assertEq(fee, 0, "no fee");
                assertEq(shares, price, "idle shares");
                assertEq(c, commitment, "owner's note");
                found = true;
            }
        }
        assertTrue(found, "IntentFilled");
    }

    /// The same fill with a 10 bps fee in force: the solver pays 0.25025 ether, the owner's note
    /// holds 0.25 ether and the adapter keeps 0.00025 ether. The fee is written to storage (slot 1,
    /// `feeBps`) as `setFee` + 14 days + `activateFee` would leave it: the fixture's proof expires
    /// before 14 days pass. The first fee also pays the zero-to-nonzero store of `accruedFees`.
    function test_intent_fill_fee_on() public {
        vm.store(address(intents), bytes32(uint256(1)), bytes32(uint256(10)));
        assertEq(intents.feeBps(), 10);
        IntentTerms memory orderTerms = terms();
        vm.warp(uint256(orderTerms.auctionStart) + 500);
        Intent[] memory list = intentList();
        (, uint256 credit, uint256 quoted) = intents.validate(list[0]);
        assertEq(credit, 0.25 ether, "credit");
        assertEq(quoted, 0.250_25 ether, "credit + fee");
        vm.deal(solver, 1 ether);
        pool.commitRoot();
        uint256 ethShares = pool.totalShares(0);
        run(
            "intent fill, fee on (10 bps; sell 500 tokenA for ETH)",
            solver,
            address(intents),
            0.3 ether,
            abi.encodeCall(intents.fill, (list, ""))
        );
        assertEq(solver.balance, 1 ether - 0.250_25 ether, "solver paid credit + fee");
        assertEq(pool.totalShares(0) - ethShares, 0.25 ether, "owner's note holds the credit");
        assertEq(intents.accruedFees(address(0)), 0.000_25 ether, "fee accrued");
        assertEq(address(intents).balance, 0.000_25 ether, "adapter holds only the fee");
    }

    function test_rfq_settle() public {
        RfqAdapter.Terms memory trade = rfqTerms();
        assertEq(
            rfq.tradeHash(trade.makerNote, trade.takerNote, trade.deadline, trade.nonce),
            vm.parseJsonBytes32(json, ".rfqMaker.tradeHash"),
            "tradeHash"
        );
        uint256 eth = address(pool).balance;
        pool.commitRoot();
        run(
            "RFQ settle (two legs, nothing public)",
            settler,
            address(rfq),
            0,
            abi.encodeCall(rfq.settle, (leg("rfqMaker"), leg("rfqTaker"), trade))
        );
        for (uint256 i = 0; i < 2; ++i) {
            assertTrue(pool.nullifierSpent(fixtureNullifier("rfqMaker", i)), "maker nf");
            assertTrue(pool.nullifierSpent(fixtureNullifier("rfqTaker", i)), "taker nf");
        }
        assertEq(address(pool).balance, eth, "no ETH moved");
        assertEq(pool.nextIndex(), 11, "six leaves");
    }

    function test_replay_and_redirect_revert() public {
        Step memory transaction = step("transfer");
        doTransfer();
        vm.expectRevert(SealPool.AlreadySpent.selector);
        pool.transact(
            transaction.proof,
            transaction.pv,
            transaction.recipient,
            transaction.relayer,
            transaction.fee,
            transaction.actionHash,
            transaction.memoHash,
            transaction.hint,
            transaction.expiry
        );

        Step memory w = step("withdraw");
        pool.commitRoot();
        vm.expectRevert(SealPool.ContextMismatch.selector);
        pool.transact(
            w.proof,
            w.pv,
            makeAddr("thief"),
            w.relayer,
            w.fee,
            w.actionHash,
            w.memoHash,
            w.hint,
            w.expiry
        );
        vm.expectRevert(SealPool.ContextMismatch.selector);
        pool.transact(
            w.proof,
            w.pv,
            w.recipient,
            makeAddr("thief"),
            w.fee,
            w.actionHash,
            w.memoHash,
            w.hint,
            w.expiry
        );
        // A changed public value fails the proof.
        uint256[76] memory bad = w.pv;
        bad[46] += 1; // publicOut limb 0
        vm.expectRevert();
        pool.transact(
            w.proof, bad, w.recipient, w.relayer, w.fee, w.actionHash, w.memoHash, w.hint, w.expiry
        );

        // An intent's proof runs only through its adapter, for its terms.
        Step memory i = step("intent");
        vm.expectRevert(SealPool.ActionUnsupported.selector);
        pool.transact(
            i.proof, i.pv, i.recipient, i.relayer, i.fee, i.actionHash, i.memoHash, i.hint, i.expiry
        );
        vm.expectRevert(SealPool.ContextMismatch.selector);
        pool.transactForAction(
            i.proof, i.pv, i.relayer, i.fee, i.actionHash, i.memoHash, i.hint, i.expiry
        );
        Intent[] memory list = intentList();
        list[0].terms.endAmount -= 1; // a lower floor than the owner signed up for
        vm.deal(solver, 1 ether);
        vm.prank(solver);
        vm.expectRevert(SealPool.ContextMismatch.selector);
        intents.fill{ value: 0.3 ether }(list, "");
    }

    function test_intent_and_rfq_replay_revert() public {
        vm.deal(solver, 2 ether);
        Intent[] memory list = intentList();
        vm.prank(solver);
        intents.fill{ value: 0.3 ether }(list, "");
        vm.prank(solver);
        vm.expectRevert(SealPool.AlreadySpent.selector);
        intents.fill{ value: 0.3 ether }(list, "");

        RfqAdapter.Terms memory trade = rfqTerms();
        rfq.settle(leg("rfqMaker"), leg("rfqTaker"), trade);
        vm.expectRevert(abi.encodeWithSelector(RfqAdapter.AlreadySpent.selector, fixtureNullifier("rfqMaker", 0)));
        rfq.settle(leg("rfqMaker"), leg("rfqTaker"), trade);
    }

    /// Every flow in one sequence, with the table of transaction gas.
    function test_gas_table() public {
        uint256 c = 0;
        uint256 gasBefore = gasleft();
        pool.commitRoot();
        c = gasBefore - gasleft();
        uint256 transfer = doTransfer();
        uint256 withdraw = doWithdraw();
        aave.setLiquidityIndex(address(token), 1.1e27);
        token.mint(address(aave), 50 * E18);
        uint256 aaveW = run("withdraw Aave", alice, address(pool), 0, transactCall(step("aave")));
        IntentTerms memory orderTerms = terms();
        vm.warp(uint256(orderTerms.auctionStart) + 500);
        vm.deal(solver, 1 ether);
        uint256 fill = run(
            "intent fill",
            solver,
            address(intents),
            0.25 ether,
            abi.encodeCall(intents.fill, (intentList(), ""))
        );
        uint256 settle = run(
            "RFQ settle",
            settler,
            address(rfq),
            0,
            abi.encodeCall(rfq.settle, (leg("rfqMaker"), leg("rfqTaker"), rfqTerms()))
        );
        console.log(
            "== SealPool + TransactVerifierP100T, transaction gas (intrinsic + calldata + exec) =="
        );
        console.log("deposit ERC-20 idle (exec, first)", depositGas[0]);
        console.log("deposit ETH idle (exec)          ", depositGas[1]);
        console.log("deposit ERC-20 Aave (exec, first)", depositGas[4]);
        console.log("commitRoot (exec, 5 leaves)      ", c);
        console.log("transfer                         ", transfer);
        console.log("withdraw, relayed                ", withdraw);
        console.log("withdraw Aave                    ", aaveW);
        console.log("intent fill (1 proof)            ", fill);
        console.log("RFQ settle (2 proofs)            ", settle);
    }
}
