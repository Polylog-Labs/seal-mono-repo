// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { console } from "forge-std/Test.sol";
import { SealPoolBase } from "./SealPoolBase.sol";
import { SealPool } from "../../src/contracts/seal/pool/SealPool.sol";
import { SealDepositAddressFactory } from "../../src/contracts/seal/deposit-addresses/SealDepositAddressFactory.sol";
import {
    SealDepositAddress,
    DepositTerms,
    Rescue,
    depositFeeCap
} from "../../src/contracts/seal/deposit-addresses/SealDepositAddress.sol";
import { MockERC20, FeeOnTransferToken } from "./mocks/MockERC20.sol";

/// A token that calls back into the factory while it is being rescued.
contract ReenteringToken is MockERC20 {
    SealDepositAddressFactory public factory;
    DepositTerms internal t;

    function arm(SealDepositAddressFactory f, DepositTerms memory terms_) external {
        factory = f;
        t = terms_;
    }

    function _move(address from, address to, uint256 amount) internal override {
        if (address(factory) != address(0)) factory.sweep(t, 0);
        super._move(from, to, amount);
    }
}

/// A contract with no way to take ETH.
contract NoEth { }

/// Deposit addresses over the mock-verifier pool: the CREATE2 formula, term checks, sweeps of
/// ERC-20 and ETH into idle and Aave notes, the fee caps, and the rescuer's EIP-712 rescue.
contract SealDepositAddressTest is SealPoolBase {
    uint256 internal constant N =
        0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    uint256 internal constant RESCUER_KEY = 0xA11CE;
    SealDepositAddressFactory internal factory;
    MockERC20 internal stray;
    address internal rescuer;
    address internal sweeper = makeAddr("sweeper");
    address internal exchange = makeAddr("exchange");

    function setUp() public override {
        super.setUp();
        factory = new SealDepositAddressFactory(pool);
        stray = new MockERC20();
        list(pool, address(stray), 0);
        rescuer = vm.addr(RESCUER_KEY);
        token.mint(exchange, 1e30);
        stray.mint(exchange, 1e30);
        vm.deal(exchange, 100 ether);
    }

    function termsOf(address asset, uint256 mode) internal returns (DepositTerms memory depositTerms) {
        depositTerms.position = idOf(asset, mode);
        depositTerms.precommitment = digest(nonce++);
        depositTerms.hint = keccak256(abi.encode("deposit address hint", nonce));
        depositTerms.maxFee = 5e18;
        depositTerms.maxFeeBps = 100;
        depositTerms.rescuer = rescuer;
    }

    function pay(address to, uint256 amount) internal {
        vm.prank(exchange);
        assertTrue(token.transfer(to, amount));
    }

    function payEth(address to, uint256 amount) internal {
        vm.prank(exchange);
        (bool success,) = to.call{ value: amount }("");
        assertTrue(success);
    }

    function sweep(DepositTerms memory depositTerms, uint256 fee)
        internal
        returns (address account, uint256 amount, bytes32 commitment, uint256 shares)
    {
        vm.prank(sweeper);
        return factory.sweep(depositTerms, fee);
    }

    /// The digest computed independently, for an address with no code yet.
    function digestOf(address account, Rescue memory rescueRequest) internal view returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256(
                    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
                ),
                keccak256("SEAL Deposit Address"),
                keccak256("1"),
                block.chainid,
                account
            )
        );
        bytes32 h = keccak256(
            abi.encode(
                keccak256(
                    "Rescue(address token,address to,uint256 fee,uint256 nonce,uint256 deadline)"
                ),
                rescueRequest
            )
        );
        return keccak256(abi.encodePacked(hex"1901", domain, h));
    }

    function rescueOf(address asset, address to, uint256 fee, uint256 n)
        internal
        view
        returns (Rescue memory rescueRequest)
    {
        rescueRequest = Rescue({ token: asset, to: to, fee: fee, nonce: n, deadline: block.timestamp + 1 hours });
    }

    // ------------------------------------------------------------------ address

    /// CREATE2 over the 45-byte proxy with `abi.encode(terms)` appended, salt 0, the factory.
    function test_address_known_from_formula() public {
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        bytes memory init = abi.encodePacked(
            hex"61",
            uint16(192 + 45),
            hex"3d81600a3d39f3363d3d373d3d3d363d73",
            factory.implementation(),
            hex"5af43d82803e903d91602b57fd5bf3",
            abi.encode(depositTerms)
        );
        address want = address(
            uint160(
                uint256(
                    keccak256(
                        abi.encodePacked(hex"ff", address(factory), bytes32(0), keccak256(init))
                    )
                )
            )
        );
        assertEq(factory.addressOf(depositTerms), want);
        assertEq(want.code.length, 0);
        pay(want, 100e18);
        (address account, uint256 amount, uint256 cap) = factory.quote(depositTerms);
        assertEq(account, want);
        assertEq(amount, 100e18);
        assertEq(cap, 1e18);
        sweep(depositTerms, 1e18);
        assertEq(keccak256(want.code), keccak256(abi.encodePacked(_slice(init, 10))));
        DepositTerms memory back = SealDepositAddress(payable(want)).terms();
        assertEq(abi.encode(back), abi.encode(depositTerms));
    }

    function _slice(bytes memory b, uint256 from) internal pure returns (bytes memory out) {
        out = new bytes(b.length - from);
        for (uint256 i = 0; i < out.length; ++i) {
            out[i] = b[from + i];
        }
    }

    function test_every_term_changes_the_address() public {
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        address base = factory.addressOf(depositTerms);
        DepositTerms[6] memory v;
        for (uint256 i = 0; i < v.length; ++i) {
            v[i] = DepositTerms({
                position: depositTerms.position,
                precommitment: depositTerms.precommitment,
                hint: depositTerms.hint,
                maxFee: depositTerms.maxFee,
                maxFeeBps: depositTerms.maxFeeBps,
                rescuer: depositTerms.rescuer
            });
        }
        v[0].position = idOf(address(token), 1);
        v[5].hint = keccak256("another hint");
        v[1].precommitment = digest(nonce++);
        v[2].maxFee = depositTerms.maxFee + 1;
        v[3].maxFeeBps = depositTerms.maxFeeBps + 1;
        v[4].rescuer = address(0xbeef);
        for (uint256 i = 0; i < v.length; ++i) {
            assertTrue(factory.addressOf(v[i]) != base);
        }
    }

    function test_terms_no_sweep_could_use_have_no_address() public {
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        depositTerms.precommitment = bytes32(0);
        vm.expectRevert(SealDepositAddressFactory.InvalidPrecommitment.selector);
        factory.addressOf(depositTerms);
        depositTerms.precommitment = bytes32(uint256(2_130_706_433));
        vm.expectRevert(SealDepositAddressFactory.InvalidPrecommitment.selector);
        factory.addressOf(depositTerms);
        depositTerms = termsOf(address(token), 0);
        depositTerms.maxFeeBps = 1001;
        vm.expectRevert(
            abi.encodeWithSelector(SealDepositAddressFactory.FeeRateTooHigh.selector, 1001)
        );
        factory.addressOf(depositTerms);
        depositTerms = termsOf(address(token), 0);
        depositTerms.rescuer = address(0);
        vm.expectRevert(SealDepositAddressFactory.MissingRescuer.selector);
        factory.addressOf(depositTerms);
        depositTerms = termsOf(address(token), 2);
        vm.expectRevert(SealDepositAddressFactory.BadPosition.selector);
        factory.addressOf(depositTerms);
        depositTerms = termsOf(address(token), 0);
        depositTerms.position |= 1 << 200;
        vm.expectRevert(SealDepositAddressFactory.BadPosition.selector);
        factory.addressOf(depositTerms);
        // A valid position the pool manager has not listed: its sweep would always revert.
        MockERC20 unlisted = new MockERC20();
        depositTerms = termsOf(address(unlisted), 0);
        vm.expectRevert(
            abi.encodeWithSelector(
                SealDepositAddressFactory.PositionNotRegistered.selector, depositTerms.position
            )
        );
        factory.addressOf(depositTerms);
        list(pool, address(unlisted), 0);
        factory.addressOf(depositTerms);
        // WETH has no Aave position (it would share ETH's aWETH).
        depositTerms = termsOf(address(weth), 1);
        vm.expectRevert(SealPool.BadMode.selector);
        factory.addressOf(depositTerms);
        // On Ethereum mainnet, idle positions only.
        depositTerms = termsOf(address(token), 1);
        factory.addressOf(depositTerms);
        vm.chainId(1);
        vm.expectRevert(
            abi.encodeWithSelector(
                SealDepositAddressFactory.IdlePositionRequired.selector, depositTerms.position
            )
        );
        factory.addressOf(depositTerms);
    }

    function test_constructor_needs_code() public {
        vm.expectRevert(SealDepositAddressFactory.NoCode.selector);
        new SealDepositAddressFactory(SealPool(payable(address(0xdead))));
    }

    // ------------------------------------------------------------------ sweeps

    function test_exchange_withdrawal_becomes_the_note_minus_the_fee() public {
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        address account = factory.addressOf(depositTerms);
        pay(account, 100e18);
        bytes32 want = pool.noteCommitment(depositTerms.position, 99e18, depositTerms.precommitment);
        vm.expectEmit(address(pool));
        emit SealPool.Deposit(depositTerms.position, want, pool.nextIndex(), 99e18, 99e18, depositTerms.hint);
        vm.expectEmit(address(factory));
        emit SealDepositAddressFactory.Swept(account, sweeper, 100e18, 1e18, want);
        (address got, uint256 amount, bytes32 commitment, uint256 shares) = sweep(depositTerms, 1e18);
        assertEq(got, account);
        assertEq(amount, 100e18);
        assertEq(commitment, want);
        assertEq(shares, 99e18);
        assertEq(token.balanceOf(sweeper), 1e18);
        assertEq(token.balanceOf(account), 0);
        assertEq(token.allowance(account, address(pool)), 0);
        assertEq(pool.totalShares(depositTerms.position), 99e18);
        // A later deposit to the same address is its own note for the same owner.
        pay(account, 10e18);
        (,, commitment, shares) = sweep(depositTerms, 0);
        assertEq(commitment, pool.noteCommitment(depositTerms.position, 10e18, depositTerms.precommitment));
        assertEq(pool.totalShares(depositTerms.position), 109e18);
    }

    function test_aave_position() public {
        DepositTerms memory depositTerms = termsOf(address(token), 1);
        address account = factory.addressOf(depositTerms);
        pay(account, 100e18);
        uint256 expect = pool.previewDeposit(address(token), 1, 99.5e18);
        (,,, uint256 shares) = sweep(depositTerms, 0.5e18);
        assertEq(shares, expect);
        assertEq(aToken.balanceOf(address(pool)), 99.5e18);
    }

    function test_eth_before_and_after_deployment() public {
        DepositTerms memory depositTerms = termsOf(address(0), 0);
        depositTerms.maxFee = 0.01 ether;
        address account = factory.addressOf(depositTerms);
        payEth(account, 1 ether);
        uint256 before = sweeper.balance;
        (,, bytes32 commitment, uint256 shares) = sweep(depositTerms, 0.01 ether);
        assertEq(shares, 0.99 ether);
        assertEq(commitment, pool.noteCommitment(depositTerms.position, 0.99 ether, depositTerms.precommitment));
        assertEq(sweeper.balance - before, 0.01 ether);
        assertEq(account.balance, 0);
        // Deployed, it still takes ETH.
        payEth(account, 2 ether);
        sweep(depositTerms, 0);
        assertEq(address(pool).balance, 2.99 ether);
        // ETH into Aave (wrapped by the pool).
        DepositTerms memory a = termsOf(address(0), 1);
        payEth(factory.addressOf(a), 1 ether);
        sweep(a, 0);
        assertEq(aWeth.balanceOf(address(pool)), 1 ether);
    }

    function test_deployed_token_address_refuses_eth() public {
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        address account = factory.addressOf(depositTerms);
        pay(account, 1e18);
        sweep(depositTerms, 0);
        vm.prank(exchange);
        (bool success,) = account.call{ value: 1 ether }("");
        assertFalse(success);
    }

    function test_fee_caps() public {
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        address account = factory.addressOf(depositTerms);
        // 1% of 100 = 1 < maxFee 5.
        pay(account, 100e18);
        vm.expectRevert(
            abi.encodeWithSelector(SealDepositAddress.FeeAboveCap.selector, 1e18 + 1, 1e18)
        );
        sweep(depositTerms, 1e18 + 1);
        // 1% of 1000 = 10 > maxFee 5.
        pay(account, 900e18);
        vm.expectRevert(
            abi.encodeWithSelector(SealDepositAddress.FeeAboveCap.selector, 5e18 + 1, 5e18)
        );
        sweep(depositTerms, 5e18 + 1);
        sweep(depositTerms, 5e18);
        assertEq(token.balanceOf(sweeper), 5e18);
    }

    function test_fee_not_below_amount() public {
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        depositTerms.maxFeeBps = 1000;
        address account = factory.addressOf(depositTerms);
        pay(account, 1);
        vm.expectRevert(abi.encodeWithSelector(SealDepositAddress.FeeNotBelowAmount.selector, 1, 1));
        sweep(depositTerms, 1);
        // Dust is swept for no fee.
        sweep(depositTerms, 0);
        assertEq(pool.totalShares(depositTerms.position), 1);
    }

    function testFuzz_quoted_cap_is_the_largest_fee(uint64 amount, uint128 maxFee, uint16 bps)
        public
    {
        amount = uint64(bound(amount, 2, type(uint64).max));
        bps = uint16(bound(bps, 0, 1000));
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        depositTerms.maxFee = maxFee;
        depositTerms.maxFeeBps = bps;
        address account = factory.addressOf(depositTerms);
        pay(account, amount);
        (,, uint256 cap) = factory.quote(depositTerms);
        assertLe(cap, maxFee);
        assertLe(cap, uint256(amount) * bps / 10_000);
        assertEq(cap, depositFeeCap(amount, depositTerms));
        if (cap + 1 < amount) {
            vm.expectRevert();
            sweep(depositTerms, cap + 1);
        }
        if (cap < amount) {
            sweep(depositTerms, cap);
            assertEq(token.balanceOf(sweeper), cap);
            assertEq(pool.totalShares(depositTerms.position), amount - cap);
        }
    }

    function test_cap_does_not_overflow() public pure {
        DepositTerms memory depositTerms;
        depositTerms.maxFee = type(uint128).max;
        depositTerms.maxFeeBps = 1000;
        assertEq(depositFeeCap(type(uint256).max, depositTerms), type(uint128).max);
        depositTerms.maxFeeBps = 1;
        assertEq(depositFeeCap(type(uint256).max, depositTerms), type(uint128).max);
        assertEq(depositFeeCap(19_999, depositTerms), 1);
    }

    function test_empty_address_sweeps_nothing_and_deploys_nothing() public {
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        vm.expectRevert(SealDepositAddress.NothingToSweep.selector);
        sweep(depositTerms, 0);
        assertEq(factory.addressOf(depositTerms).code.length, 0);
    }

    function test_fee_on_transfer_token_waits_in_the_address() public {
        FeeOnTransferToken feeToken = new FeeOnTransferToken();
        feeToken.mint(exchange, 1000e18);
        list(pool, address(feeToken), 0);
        DepositTerms memory depositTerms = termsOf(address(feeToken), 0);
        address account = factory.addressOf(depositTerms);
        vm.prank(exchange);
        assertTrue(feeToken.transfer(account, 100e18));
        vm.expectRevert(SealPool.InexactTransfer.selector);
        sweep(depositTerms, 0);
        assertEq(feeToken.balanceOf(account), 99e18);
    }

    function test_only_the_factory_drives_an_address_and_the_implementation_is_inert() public {
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        address account = factory.addressOf(depositTerms);
        pay(account, 1e18);
        sweep(depositTerms, 0);
        pay(account, 1e18);
        vm.expectRevert(
            abi.encodeWithSelector(SealDepositAddress.NotFactory.selector, address(this))
        );
        SealDepositAddress(payable(account)).sweep(0, address(this));
        SealDepositAddress impl = SealDepositAddress(payable(factory.implementation()));
        vm.expectRevert(SealDepositAddress.NotADepositAddress.selector);
        impl.terms();
        vm.expectRevert(SealDepositAddress.NotADepositAddress.selector);
        impl.feeCap(1);
        vm.prank(address(factory));
        vm.expectRevert(SealDepositAddress.NotADepositAddress.selector);
        impl.sweep(0, address(this));
        (bool success,) = address(impl).call{ value: 1 }("");
        assertFalse(success);
    }

    // ------------------------------------------------------------------ rescue

    function test_rescuer_moves_a_mistaken_token_and_the_submitter_is_paid() public {
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        address account = factory.addressOf(depositTerms);
        vm.prank(exchange);
        assertTrue(stray.transfer(account, 100e18));
        pay(account, 7e18);
        address to = makeAddr("to");
        Rescue memory rescueRequest = rescueOf(address(stray), to, 1e18, 0);
        bytes memory sig = _sig(digestOf(account, rescueRequest));
        vm.expectEmit(address(factory));
        emit SealDepositAddressFactory.Rescued(account, address(stray), to, 100e18, 1e18, sweeper);
        vm.prank(sweeper);
        (, uint256 amount) = factory.rescue(depositTerms, rescueRequest, sig);
        assertEq(amount, 100e18);
        assertEq(stray.balanceOf(to), 99e18);
        assertEq(stray.balanceOf(sweeper), 1e18);
        assertEq(SealDepositAddress(payable(account)).rescueNonce(), 1);
        assertEq(SealDepositAddress(payable(account)).rescueDigest(rescueRequest), digestOf(account, rescueRequest));
        // The bound token stayed and still sweeps into the note.
        assertEq(token.balanceOf(account), 7e18);
        // Replaying the same signature fails on the nonce.
        vm.prank(exchange);
        assertTrue(stray.transfer(account, 1e18));
        vm.expectRevert(SealDepositAddress.InvalidNonce.selector);
        factory.rescue(depositTerms, rescueRequest, sig);
    }

    /// A rescue may send the token to the right deposit address, which sweeps it into a note.
    function test_rescue_to_the_right_deposit_address() public {
        DepositTerms memory wrong = termsOf(address(stray), 0);
        DepositTerms memory right = termsOf(address(token), 0);
        address account = factory.addressOf(right);
        address target = factory.addressOf(wrong);
        // The exchange paid `token` into the `stray` address: rescue it to the token address.
        pay(target, 50e18);
        Rescue memory rescueRequest = rescueOf(address(token), account, 0, 0);
        factory.rescue(wrong, rescueRequest, _sig(digestOf(target, rescueRequest)));
        (,,, uint256 shares) = sweep(right, 0);
        assertEq(shares, 50e18);
    }

    function test_eth_sent_to_a_token_address_before_deployment_is_rescued() public {
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        address account = factory.addressOf(depositTerms);
        payEth(account, 1 ether);
        address to = makeAddr("to");
        Rescue memory rescueRequest = rescueOf(address(0), to, 0.1 ether, 0);
        vm.prank(sweeper);
        factory.rescue(depositTerms, rescueRequest, _sig(digestOf(account, rescueRequest)));
        assertEq(to.balance, 0.9 ether);
        assertEq(sweeper.balance, 0.1 ether);
    }

    function test_no_rescue_touches_the_bound_token() public {
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        address account = factory.addressOf(depositTerms);
        pay(account, 1e18);
        Rescue memory rescueRequest = rescueOf(address(token), makeAddr("to"), 0, 0);
        bytes memory signature = _sig(digestOf(account, rescueRequest));
        vm.expectRevert(
            abi.encodeWithSelector(SealDepositAddress.BoundToken.selector, address(token))
        );
        factory.rescue(depositTerms, rescueRequest, signature);
        DepositTerms memory otherTerms = termsOf(address(0), 0);
        address ea = factory.addressOf(otherTerms);
        payEth(ea, 1 ether);
        rescueRequest = rescueOf(address(0), makeAddr("to"), 0, 0);
        signature = _sig(digestOf(ea, rescueRequest));
        vm.expectRevert(abi.encodeWithSelector(SealDepositAddress.BoundToken.selector, address(0)));
        factory.rescue(otherTerms, rescueRequest, signature);
    }

    function test_rescue_checks_signature_nonce_and_deadline() public {
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        address account = factory.addressOf(depositTerms);
        vm.prank(exchange);
        assertTrue(stray.transfer(account, 10e18));
        address to = makeAddr("to");
        Rescue memory rescueRequest = rescueOf(address(stray), to, 0, 0);
        bytes32 h = digestOf(account, rescueRequest);
        // Another key.
        (uint8 v, bytes32 rr, bytes32 s) = vm.sign(0xB0B, h);
        vm.expectRevert(SealDepositAddress.InvalidSignature.selector);
        factory.rescue(depositTerms, rescueRequest, abi.encodePacked(rr, s, v));
        // The malleable twin (high s), a bad v, and a 64-byte signature.
        (v, rr, s) = vm.sign(RESCUER_KEY, h);
        bytes32 hs = bytes32(N - uint256(s));
        vm.expectRevert(SealDepositAddress.InvalidSignature.selector);
        factory.rescue(depositTerms, rescueRequest, abi.encodePacked(rr, hs, v == 27 ? uint8(28) : uint8(27)));
        vm.expectRevert(SealDepositAddress.InvalidSignature.selector);
        factory.rescue(depositTerms, rescueRequest, abi.encodePacked(rr, s, uint8(v - 27)));
        vm.expectRevert(SealDepositAddress.InvalidSignature.selector);
        factory.rescue(depositTerms, rescueRequest, abi.encodePacked(rr, s));
        // A wrong nonce, then an expired deadline.
        Rescue memory r1 = rescueOf(address(stray), to, 0, 1);
        bytes memory sig1 = _sig(digestOf(account, r1));
        vm.expectRevert(SealDepositAddress.InvalidNonce.selector);
        factory.rescue(depositTerms, r1, sig1);
        vm.warp(rescueRequest.deadline + 1);
        bytes memory sig = abi.encodePacked(rr, s, v);
        vm.expectRevert(SealDepositAddress.RescueExpired.selector);
        factory.rescue(depositTerms, rescueRequest, sig);
    }

    function test_rescue_refuses_stranded_recipients_and_big_fees() public {
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        address account = factory.addressOf(depositTerms);
        vm.prank(exchange);
        assertTrue(stray.transfer(account, 10e18));
        address[5] memory bad =
            [address(0), account, address(pool), address(factory), factory.implementation()];
        for (uint256 i = 0; i < bad.length; ++i) {
            Rescue memory rescueRequest = rescueOf(address(stray), bad[i], 0, 0);
            bytes memory signature = _sig(digestOf(account, rescueRequest));
            vm.expectRevert(
                abi.encodeWithSelector(SealDepositAddress.InvalidRecipient.selector, bad[i])
            );
            factory.rescue(depositTerms, rescueRequest, signature);
        }
        Rescue memory self_ = rescueOf(address(stray), address(stray), 0, 0);
        bytes memory sg = _sig(digestOf(account, self_));
        vm.expectRevert(
            abi.encodeWithSelector(SealDepositAddress.InvalidRecipient.selector, address(stray))
        );
        factory.rescue(depositTerms, self_, sg);
        Rescue memory big = rescueOf(address(stray), makeAddr("to"), 10e18, 0);
        sg = _sig(digestOf(account, big));
        vm.expectRevert(
            abi.encodeWithSelector(SealDepositAddress.FeeNotBelowAmount.selector, 10e18, 10e18)
        );
        factory.rescue(depositTerms, big, sg);
        Rescue memory none = rescueOf(address(token), makeAddr("to"), 0, 0);
        DepositTerms memory otherTerms = termsOf(address(stray), 0);
        address ea = factory.addressOf(otherTerms);
        sg = _sig(digestOf(ea, none));
        vm.expectRevert(SealDepositAddress.NothingToRescue.selector);
        factory.rescue(otherTerms, none, sg);
    }

    function test_rescued_token_cannot_reenter_the_factory() public {
        ReenteringToken bad = new ReenteringToken();
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        address account = factory.addressOf(depositTerms);
        bad.mint(account, 10e18);
        pay(account, 1e18);
        bad.arm(factory, depositTerms);
        Rescue memory rescueRequest = rescueOf(address(bad), makeAddr("to"), 0, 0);
        bytes memory signature = _sig(digestOf(account, rescueRequest));
        vm.expectRevert(SealDepositAddress.TokenCallFailed.selector);
        factory.rescue(depositTerms, rescueRequest, signature);
        assertEq(token.balanceOf(account), 1e18);
    }

    /// An ETH rescue that cannot pay reverts whole and keeps its nonce.
    function test_eth_rescue_that_cannot_pay_keeps_its_nonce() public {
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        address account = factory.addressOf(depositTerms);
        payEth(account, 1 ether);
        NoEth sink = new NoEth();
        Rescue memory rescueRequest = rescueOf(address(0), address(sink), 0, 0);
        bytes memory signature = _sig(digestOf(account, rescueRequest));
        vm.expectRevert(
            abi.encodeWithSelector(SealDepositAddress.EthTransferFailed.selector, address(sink))
        );
        factory.rescue(depositTerms, rescueRequest, signature);
        assertEq(account.code.length, 0);
        Rescue memory ok = rescueOf(address(0), makeAddr("to"), 0, 0);
        factory.rescue(depositTerms, ok, _sig(digestOf(account, ok)));
        assertEq(SealDepositAddress(payable(account)).rescueNonce(), 1);
    }

    function _sig(bytes32 h) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(RESCUER_KEY, h);
        return abi.encodePacked(r, s, v);
    }

    // ------------------------------------------------------------------ gas

    /// First sweep (deploys the address) and a later one, ERC-20 idle and Aave, ETH idle; and a
    /// rescue. Mock Aave; warm pool positions and factory; each address is new (cold). Mean of 8
    /// runs (leaf inserts vary).
    function test_gas_deposit_addresses() public {
        depositToken(bob, 1e18, 0);
        depositToken(bob, 1e18, 1);
        depositEth(bob, 0.1 ether);
        uint256[6] memory sum;
        // Run 0 warms the factory and implementation and is not counted.
        for (uint256 r = 0; r < 9; ++r) {
            if (r == 1) delete sum;
            // A fifth leaf per run rotates each flow through the tree positions (a leaf insert
            // costs one compression per subtree it completes).
            depositToken(bob, 1e18, 0);
            DepositTerms memory depositTerms = termsOf(address(token), 0);
            address account = factory.addressOf(depositTerms);
            pay(account, 100e18);
            vm.prank(sweeper);
            uint256 gasBefore = gasleft();
            factory.sweep(depositTerms, 1e18);
            sum[0] += gasBefore - gasleft();
            pay(account, 100e18);
            vm.prank(sweeper);
            gasBefore = gasleft();
            factory.sweep(depositTerms, 1e18);
            sum[1] += gasBefore - gasleft();
            depositTerms = termsOf(address(token), 1);
            pay(factory.addressOf(depositTerms), 100e18);
            vm.prank(sweeper);
            gasBefore = gasleft();
            factory.sweep(depositTerms, 1e18);
            sum[2] += gasBefore - gasleft();
            depositTerms = termsOf(address(0), 0);
            payEth(factory.addressOf(depositTerms), 0.1 ether);
            vm.prank(sweeper);
            gasBefore = gasleft();
            factory.sweep(depositTerms, 0.001 ether);
            sum[3] += gasBefore - gasleft();
            depositTerms = termsOf(address(token), 0);
            account = factory.addressOf(depositTerms);
            vm.prank(exchange);
            assertTrue(stray.transfer(account, 10e18));
            Rescue memory otherRequest = rescueOf(address(stray), exchange, 0.1e18, 0);
            bytes memory signature = _sig(digestOf(account, otherRequest));
            vm.prank(sweeper);
            gasBefore = gasleft();
            factory.rescue(depositTerms, otherRequest, signature);
            sum[4] += gasBefore - gasleft();
        }
        console.log("deposit address: first sweep, ERC-20 idle (deploys)", sum[0] / 8);
        console.log("deposit address: later sweep, ERC-20 idle          ", sum[1] / 8);
        console.log("deposit address: first sweep, ERC-20 Aave          ", sum[2] / 8);
        console.log("deposit address: first sweep, ETH idle             ", sum[3] / 8);
        console.log("deposit address: first rescue, ERC-20 (deploys)    ", sum[4] / 8);
    }
}
