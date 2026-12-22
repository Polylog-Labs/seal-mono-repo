// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { console } from "forge-std/Test.sol";
import { SealPoolBase } from "./SealPoolBase.sol";
import { SealPool, IWETH } from "../../src/contracts/seal/pool/SealPool.sol";
import { IAaveV3 } from "../../src/contracts/seal/pool/IAaveV3.sol";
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

/// Report the proxy's nonce at the start of a pool claim, then abort the claim.
contract ClaimObserver {
    error NonceAtClaim(uint256 nonce);

    function claim() external view {
        revert NonceAtClaim(SealDepositAddress(payable(msg.sender)).rescueNonce());
    }
}

/// Pays with the 2,300-gas stipend of `send` and `transfer` (a value call given no gas).
contract StipendSender {
    function pay(address payable to) external payable returns (bool sent) {
        (sent,) = to.call{ value: msg.value, gas: 0 }("");
    }
}

/// Deposit addresses over the mock-verifier pool: the CREATE2 formula, term checks, sweeps of
/// ERC-20 and ETH into idle notes, the fee caps, and the rescuer's EIP-712 rescue.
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

    // --- Address ---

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
        v[0].position = idOf(address(stray), 0);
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
    }

    function testFuzz_only_idle_positions_on_any_chain(uint64 chainId) public {
        vm.chainId(chainId);
        factory = new SealDepositAddressFactory(pool);
        for (uint256 i; i < 2; ++i) {
            address asset = i == 0 ? address(token) : address(0);
            DepositTerms memory idle = termsOf(asset, 0);
            assertEq(factory.argsOf(idle), abi.encode(idle));
            assertTrue(factory.addressOf(idle) != address(0));

            DepositTerms memory earning = termsOf(asset, 1);
            assertTrue(pool.registered(earning.position));
            bytes memory reason = abi.encodeWithSelector(
                SealDepositAddressFactory.IdlePositionRequired.selector, earning.position
            );
            vm.expectRevert(reason);
            factory.argsOf(earning);
            vm.expectRevert(reason);
            factory.addressOf(earning);
            vm.expectRevert(reason);
            factory.quote(earning);
            vm.expectRevert(reason);
            factory.sweep(earning, 0);
            // Rescue checks only the rescuer's signature (here, none).
            vm.expectRevert(SealDepositAddress.InvalidSignature.selector);
            factory.rescue(earning, rescueOf(address(stray), recipient, 0, 0), "");
        }
    }

    function test_constructor_needs_code() public {
        vm.expectRevert(SealDepositAddressFactory.NoCode.selector);
        new SealDepositAddressFactory(SealPool(payable(address(0xdead))));
    }

    // --- Sweeps ---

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

    function test_idle_sweep_succeeds_if_aave_pauses_after_funding() public {
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        address account = factory.addressOf(depositTerms);
        pay(account, 100e18);
        aave.setPaused(true);
        (,,, uint256 shares) = sweep(depositTerms, 0.5e18);
        assertEq(shares, 99.5e18);
        assertEq(token.balanceOf(address(pool)), shares);
        assertEq(token.balanceOf(account), 0);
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

    // --- Rescue ---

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

    // --- ETH from the pool, other chains ---

    /// Issue #375: a SEAL ETH withdrawal to a swept token address. The address takes ETH from the
    /// pool, so the payout is not deferred to `pool.pending(account)`, and the rescuer moves it.
    function test_eth_withdrawal_to_a_swept_token_address_is_rescued() public {
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        address account = factory.addressOf(depositTerms);
        pay(account, 100e18);
        sweep(depositTerms, 0);
        assertGt(account.code.length, 0);

        depositEth(alice, 2 ether);
        uint256 ethId = idOf(address(0), 0);
        uint256 supplyBefore = pool.totalShares(ethId);
        withdraw(ethId, 1 ether, account, relayer, 0);
        assertEq(pool.totalShares(ethId), supplyBefore - 1 ether);
        assertEq(pool.pending(account), 0);
        assertEq(account.balance, 1 ether);

        address to = makeAddr("to");
        Rescue memory rescueRequest = rescueOf(address(0), to, 0, 0);
        vm.prank(sweeper);
        (, uint256 amount) = factory.rescue(depositTerms, rescueRequest, _sig(digestOf(account, rescueRequest)));
        assertEq(amount, 1 ether);
        assertEq(to.balance, 1 ether);
        assertEq(account.balance, 0);
        // Other senders are still refused at a token address.
        vm.prank(exchange);
        (bool success,) = account.call{ value: 1 ether }("");
        assertFalse(success);
    }

    function deferredPayout() internal returns (DepositTerms memory depositTerms, address account) {
        depositTerms = termsOf(address(token), 0);
        account = factory.addressOf(depositTerms);
        pay(account, 1e18);
        sweep(depositTerms, 0);
        depositEth(alice, 2 ether);
        bytes memory code = account.code;
        vm.etch(account, hex"60006000fd"); // revert(0, 0)
        withdraw(idOf(address(0), 0), 1 ether, account, relayer, 0);
        vm.etch(account, code);
        assertEq(pool.pending(account), 1 ether);
        assertEq(account.balance, 0);
    }

    function test_eth_rescue_checks_the_full_fee_before_claiming() public {
        (DepositTerms memory terms, address account) = deferredPayout();
        Rescue memory request = rescueOf(address(0), makeAddr("to"), 1 ether, 0);
        bytes memory signature = _sig(digestOf(account, request));
        vm.expectCall(address(pool), abi.encodeCall(SealPool.claim, ()), 0);
        vm.expectRevert(abi.encodeWithSelector(SealDepositAddress.FeeNotBelowAmount.selector, 1 ether, 1 ether));
        factory.rescue(terms, request, signature);
        assertEq(pool.pending(account), 1 ether);
        assertEq(SealDepositAddress(payable(account)).rescueNonce(), 0);
    }

    function test_eth_rescue_consumes_the_nonce_before_calling_the_pool() public {
        (DepositTerms memory terms, address account) = deferredPayout();
        Rescue memory request = rescueOf(address(0), makeAddr("to"), 0, 0);
        bytes memory signature = _sig(digestOf(account, request));
        vm.mockFunction(address(pool), address(new ClaimObserver()), abi.encodeCall(SealPool.claim, ()));
        vm.expectRevert(abi.encodeWithSelector(ClaimObserver.NonceAtClaim.selector, 1));
        factory.rescue(terms, request, signature);
        assertEq(SealDepositAddress(payable(account)).rescueNonce(), 0);
        assertEq(pool.pending(account), 1 ether);
    }

    function test_token_rescue_leaves_a_deferred_eth_payout_alone() public {
        (DepositTerms memory terms, address account) = deferredPayout();
        vm.prank(exchange);
        assertTrue(stray.transfer(account, 5e18));
        address to = makeAddr("to");
        Rescue memory request = rescueOf(address(stray), to, 0, 0);
        vm.expectCall(address(pool), abi.encodeCall(SealPool.claim, ()), 0);
        factory.rescue(terms, request, _sig(digestOf(account, request)));
        assertEq(stray.balanceOf(to), 5e18);
        assertEq(pool.pending(account), 1 ether);
        assertEq(account.balance, 0);
    }

    function test_failed_eth_rescue_restores_credit_nonce_and_fee() public {
        (DepositTerms memory terms, address account) = deferredPayout();
        address sink = address(new NoEth());
        Rescue memory request = rescueOf(address(0), sink, 0.01 ether, 0);
        bytes memory signature = _sig(digestOf(account, request));
        uint256 beforeFee = sweeper.balance;
        vm.prank(sweeper);
        vm.expectRevert(abi.encodeWithSelector(SealDepositAddress.EthTransferFailed.selector, sink));
        factory.rescue(terms, request, signature);
        assertEq(sweeper.balance, beforeFee);
        assertEq(pool.pending(account), 1 ether);
        assertEq(account.balance, 0);
        assertEq(SealDepositAddress(payable(account)).rescueNonce(), 0);
    }

    function test_signed_eth_rescue_still_works_after_claim_for() public {
        (DepositTerms memory terms, address account) = deferredPayout();
        address to = makeAddr("to");
        Rescue memory request = rescueOf(address(0), to, 0, 0);
        bytes memory signature = _sig(digestOf(account, request));
        pool.claimFor(account);
        assertEq(pool.pending(account), 0);
        assertEq(account.balance, 1 ether);
        vm.expectCall(address(pool), abi.encodeCall(SealPool.claim, ()), 0);
        factory.rescue(terms, request, signature);
        assertEq(to.balance, 1 ether);
        assertEq(account.balance, 0);
        assertEq(SealDepositAddress(payable(account)).rescueNonce(), 1);
    }

    /// A deferred payout and the ETH already at the address fund a single rescue.
    function test_eth_rescue_claims_a_deferred_pool_payout() public {
        (DepositTerms memory depositTerms, address account) = deferredPayout();
        withdraw(idOf(address(0), 0), 0.5 ether, account, relayer, 0);
        // A direct claim by the submitter only checks the submitter's own credit.
        vm.prank(sweeper);
        vm.expectRevert(SealPool.NothingToClaim.selector);
        pool.claim();

        address to = makeAddr("to");
        Rescue memory rescueRequest = rescueOf(address(0), to, 0.01 ether, 0);
        vm.expectEmit(address(pool));
        emit SealPool.Claimed(account, 1 ether);
        vm.prank(sweeper);
        (, uint256 amount) = factory.rescue(depositTerms, rescueRequest, _sig(digestOf(account, rescueRequest)));
        assertEq(amount, 1.5 ether);
        assertEq(pool.pending(account), 0);
        assertEq(to.balance, 1.49 ether);
        assertEq(sweeper.balance, 0.01 ether);
        assertEq(account.balance, 0);
        assertEq(SealDepositAddress(payable(account)).rescueNonce(), 1);
    }

    /// Issue #376, the bound token's address has no code on the other chain.
    function testFuzz_same_address_on_another_chain_is_rescued(uint64 otherChain) public {
        _rescueOnAnotherChain(otherChain, false);
    }

    /// Issue #376, a token deployed at the same address on both chains.
    function testFuzz_same_address_on_another_chain_keeps_the_bound_token(uint64 otherChain) public {
        _rescueOnAnotherChain(otherChain, true);
    }

    /// The factory at the same address on another chain predicts the same deposit address. There
    /// the position is not registered: sweep and prediction still refuse the terms, and the rescuer
    /// moves anything but the bound token.
    function _rescueOnAnotherChain(uint64 otherChain, bool boundTokenHasCode) internal {
        address where = makeAddr("factory at the same deployer nonce");
        uint256 snapshot = vm.snapshotState();
        _deployFactoryAt(where, pool);
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        address home = SealDepositAddressFactory(where).addressOf(depositTerms);
        vm.revertToState(snapshot);

        // Another chain, whose pool lists ETH only.
        vm.chainId(otherChain);
        SealPool other = new SealPool(
            verifier, hasher, IAaveV3(address(aave)), IWETH(address(weth)), NO_BATCH, consolidationVerifier, manager
        );
        list(other, address(0), 0);
        if (!boundTokenHasCode) vm.etch(address(token), "");
        _deployFactoryAt(where, other);
        SealDepositAddressFactory away = SealDepositAddressFactory(where);
        assertEq(_predictAt(where, depositTerms), home);

        bytes memory notRegistered = abi.encodeWithSelector(
            SealDepositAddressFactory.PositionNotRegistered.selector, depositTerms.position
        );
        vm.expectRevert(notRegistered);
        away.addressOf(depositTerms);

        // This chain's version of the token, and ETH, sent to the address by mistake.
        MockERC20 local = new MockERC20();
        local.mint(home, 1000e18);
        payEth(home, 1 ether);
        if (boundTokenHasCode) pay(home, 5e18);
        vm.expectRevert(notRegistered);
        away.sweep(depositTerms, 0);

        address to = makeAddr("to");
        Rescue memory rescueRequest = rescueOf(address(local), to, 0, 0);
        (address account, uint256 amount) =
            away.rescue(depositTerms, rescueRequest, _sig(digestOf(home, rescueRequest)));
        assertEq(account, home);
        assertEq(amount, 1000e18);
        assertEq(local.balanceOf(to), 1000e18);
        rescueRequest = rescueOf(address(0), to, 0, 1);
        away.rescue(depositTerms, rescueRequest, _sig(digestOf(home, rescueRequest)));
        assertEq(to.balance, 1 ether);

        // The bound token never leaves by rescue, whether or not it exists here.
        rescueRequest = rescueOf(address(token), to, 0, 2);
        bytes memory signature = _sig(digestOf(home, rescueRequest));
        vm.expectRevert(abi.encodeWithSelector(SealDepositAddress.BoundToken.selector, address(token)));
        away.rescue(depositTerms, rescueRequest, signature);
        if (boundTokenHasCode) assertEq(token.balanceOf(home), 5e18);
        // Every term still binds the address: other terms are another address.
        depositTerms.rescuer = makeAddr("someone else");
        assertTrue(_predictAt(where, depositTerms) != home);
    }

    function test_rescue_needs_a_rescuer() public {
        DepositTerms memory depositTerms = termsOf(address(token), 0);
        depositTerms.rescuer = address(0);
        vm.expectRevert(SealDepositAddressFactory.MissingRescuer.selector);
        factory.rescue(depositTerms, rescueOf(address(stray), recipient, 0, 0), "");
    }

    /// After its first sweep an ETH address is a proxy. Its call to the implementation, cold in a new
    /// transaction, costs more than the 2,300-gas stipend of `send` and `transfer`: such a payment
    /// fails at its sender (SPEC §4.12). Each call below is its own transaction.
    /// forge-config: default.isolate = true
    function test_deployed_eth_address_refuses_stipend_payments() public {
        DepositTerms memory depositTerms = termsOf(address(0), 0);
        address account = factory.addressOf(depositTerms);
        StipendSender sender = new StipendSender();
        assertTrue(sender.pay{ value: 1 ether }(payable(account)));
        sweep(depositTerms, 0);
        assertGt(account.code.length, 0);
        assertFalse(sender.pay{ value: 1 ether }(payable(account)));
        assertEq(account.balance, 0);
        assertEq(address(sender).balance, 1 ether);
    }

    /// Run the factory's constructor at a fixed address, as one deployer at one nonce would on
    /// every chain.
    function _deployFactoryAt(address where, SealPool targetPool) internal {
        vm.etch(where, abi.encodePacked(type(SealDepositAddressFactory).creationCode, abi.encode(targetPool)));
        (bool success, bytes memory runtime) = where.call("");
        assertTrue(success);
        vm.etch(where, runtime);
    }

    /// CREATE2 over the proxy with the terms appended, without the factory's checks.
    function _predictAt(address where, DepositTerms memory depositTerms) internal view returns (address) {
        bytes memory init = abi.encodePacked(
            hex"61",
            uint16(192 + 45),
            hex"3d81600a3d39f3363d3d373d3d3d363d73",
            SealDepositAddressFactory(where).implementation(),
            hex"5af43d82803e903d91602b57fd5bf3",
            abi.encode(depositTerms)
        );
        return address(uint160(uint256(keccak256(abi.encodePacked(hex"ff", where, bytes32(0), keccak256(init))))));
    }

    function _sig(bytes32 h) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(RESCUER_KEY, h);
        return abi.encodePacked(r, s, v);
    }

    // --- Gas measurements ---

    /// First sweep (deploys the address), repeat sweep and rescue. Warm pool positions and
    /// factory, cold addresses. Three leaves per run rotate each flow through the tree positions.
    function test_gas_deposit_addresses() public {
        depositToken(bob, 1e18, 0);
        depositEth(bob, 0.1 ether);
        uint256[4] memory sum;
        // Run 0 warms the factory and implementation and is not counted.
        for (uint256 r = 0; r < 9; ++r) {
            if (r == 1) delete sum;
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
            depositTerms = termsOf(address(0), 0);
            payEth(factory.addressOf(depositTerms), 0.1 ether);
            vm.prank(sweeper);
            gasBefore = gasleft();
            factory.sweep(depositTerms, 0.001 ether);
            sum[2] += gasBefore - gasleft();
            depositTerms = termsOf(address(token), 0);
            account = factory.addressOf(depositTerms);
            vm.prank(exchange);
            assertTrue(stray.transfer(account, 10e18));
            Rescue memory otherRequest = rescueOf(address(stray), exchange, 0.1e18, 0);
            bytes memory signature = _sig(digestOf(account, otherRequest));
            vm.prank(sweeper);
            gasBefore = gasleft();
            factory.rescue(depositTerms, otherRequest, signature);
            sum[3] += gasBefore - gasleft();
        }
        console.log("deposit address: first sweep, ERC-20 idle (deploys)", sum[0] / 8);
        console.log("deposit address: later sweep, ERC-20 idle          ", sum[1] / 8);
        console.log("deposit address: first sweep, ETH idle             ", sum[2] / 8);
        console.log("deposit address: first rescue, ERC-20 (deploys)    ", sum[3] / 8);
    }
}
