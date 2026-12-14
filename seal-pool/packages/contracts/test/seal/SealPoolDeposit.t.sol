// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import { SealPoolBase } from "./SealPoolBase.sol";
import { SealPool, IWETH } from "../../src/contracts/seal/pool/SealPool.sol";
import { IAaveV3 } from "../../src/contracts/seal/pool/IAaveV3.sol";
import { ITransactVerifier } from "../../src/contracts/seal/verifiers/ITransactVerifier.sol";
import { MockERC20, FeeOnTransferToken, NoReturnToken } from "./mocks/MockERC20.sol";
import { MockAToken } from "./mocks/MockAave.sol";

contract SealPoolDepositTest is SealPoolBase {
    function test_deposit_eth_idle() public {
        bytes32 hint = keccak256("deposit hint");
        bytes32 pre = digest(77);
        bytes32 want = pool.noteCommitment(0, 1 ether, pre);
        vm.expectEmit(address(pool));
        emit SealPool.Deposit(0, want, 0, 1 ether, 1 ether, hint);
        vm.prank(alice);
        (bytes32 cm, uint256 shares) =
            pool.deposit{ value: 1 ether }(address(0), 1 ether, pre, 0, hint);
        assertEq(cm, want);
        assertEq(shares, 1 ether);
        assertEq(pool.totalShares(0), 1 ether);
        assertEq(pool.nextIndex(), 1);
        assertEq(address(pool).balance, 1 ether);
    }

    function test_deposit_eth_rejects() public {
        vm.startPrank(alice);
        vm.expectRevert(SealPool.WrongValue.selector);
        pool.deposit{ value: 1 ether }(address(0), 2 ether, digest(1), 0, bytes32(0));
        vm.expectRevert(SealPool.WrongValue.selector);
        pool.deposit{ value: 1 ether }(address(0), 2 ether, digest(1), 1, bytes32(0));
        vm.expectRevert(SealPool.BadMode.selector);
        pool.deposit{ value: 1 ether }(address(0), 1 ether, digest(1), 2, bytes32(0));
        vm.expectRevert(SealPool.ZeroAmount.selector);
        pool.deposit(address(0), 0, digest(1), 0, bytes32(0));
        vm.stopPrank();
    }

    function test_eth_idle_deposits_are_uncapped() public {
        vm.deal(alice, 20 ether);
        depositEth(alice, 10 ether);
        depositEth(alice, 2 ether);
        assertEq(address(pool).balance, 12 ether);
        assertEq(pool.totalShares(0), 12 ether);
    }

    function test_erc20_is_uncapped() public {
        depositToken(alice, 1e30, 0);
        assertEq(token.balanceOf(address(pool)), 1e30);
    }

    function test_deposit_erc20_idle() public {
        uint256 shares = depositToken(alice, 5e18, 0);
        assertEq(shares, 5e18);
        assertEq(token.balanceOf(address(pool)), 5e18);
        assertEq(pool.totalShares(idOf(address(token), 0)), 5e18);
    }

    function test_deposit_erc20_aave() public {
        uint256 id = idOf(address(token), 1);
        assertEq(pool.previewDeposit(address(token), 1, 5e18), 5e18 * pool.VIRTUAL_SHARES());
        uint256 shares = depositToken(alice, 5e18, 1);
        // First deposit: amount · (0 + V) / (0 + 1).
        assertEq(shares, 5e18 * pool.VIRTUAL_SHARES());
        assertEq(token.balanceOf(address(pool)), 0, "all supplied");
        assertEq(aToken.balanceOf(address(pool)), 5e18);
        assertEq(pool.totalShares(id), shares);
        assertEq(pool.aTokenOf(address(token)), address(aToken));
        assertEq(token.allowance(address(pool), address(aave)), 0, "no standing allowance");
        // Second deposit at the same rate.
        uint256 s2 = depositToken(bob, 1e18, 1);
        assertEq(s2, 1e18 * (shares + pool.VIRTUAL_SHARES()) / (5e18 + 1));
    }

    function test_idle_and_aave_positions_are_separate() public {
        depositToken(alice, 3e18, 0);
        depositToken(alice, 2e18, 1);
        assertEq(pool.totalShares(idOf(address(token), 0)), 3e18);
        assertEq(token.balanceOf(address(pool)), 3e18);
        assertEq(aToken.balanceOf(address(pool)), 2e18);
    }

    function test_precommitments_use_all_256_bits() public {
        uint256 id = idOf(address(token), 0);
        bytes32 pre = bytes32(type(uint256).max);
        bytes32 cm = pool.noteCommitment(id, 1, pre);
        assertNotEq(cm, pool.noteCommitment(id, 1, bytes32(uint256(pre) >> 1)));
        vm.prank(alice);
        (bytes32 leaf,) = pool.deposit(address(token), 1, pre, 0, bytes32(0));
        assertEq(leaf, cm);
    }

    function test_deposit_rejects_bad_inputs() public {
        vm.startPrank(alice);
        vm.expectRevert(SealPool.ZeroPrecommitment.selector);
        pool.deposit(address(token), 1, bytes32(0), 0, bytes32(0));
        vm.expectRevert(SealPool.BadMode.selector);
        pool.deposit(address(token), 1, digest(1), 2, bytes32(0));
        vm.expectRevert(SealPool.WrongValue.selector);
        pool.deposit{ value: 1 }(address(token), 1, digest(1), 0, bytes32(0));
        vm.expectRevert(SealPool.AmountTooLarge.selector);
        pool.deposit(address(token), uint256(type(uint128).max) + 1, digest(1), 0, bytes32(0));
        vm.stopPrank();
    }

    function test_aave_shares_must_fit_128_bits() public {
        // 2^128 / 10^6 tokens would mint more than 2^128 shares at the first rate.
        vm.prank(alice);
        vm.expectRevert(SealPool.AmountTooLarge.selector);
        pool.deposit(address(token), uint256(type(uint128).max) / 1e6 + 1, digest(1), 1, bytes32(0));
    }

    function test_fee_on_transfer_rejected() public {
        FeeOnTransferToken fot = new FeeOnTransferToken();
        aave.listReserve(address(fot));
        list(pool, address(fot), 0);
        list(pool, address(fot), 1);
        fot.mint(alice, 1e20);
        vm.startPrank(alice);
        fot.approve(address(pool), type(uint256).max);
        vm.expectRevert(SealPool.InexactTransfer.selector);
        pool.deposit(address(fot), 1e18, digest(1), 0, bytes32(0));
        vm.expectRevert(SealPool.InexactTransfer.selector);
        pool.deposit(address(fot), 1e18, digest(1), 1, bytes32(0));
        vm.stopPrank();
    }

    function test_aave_unlisted_token() public {
        MockERC20 other = new MockERC20();
        other.mint(alice, 1e20);
        // The Aave listing checks the reserve.
        vm.prank(manager);
        vm.expectRevert(SealPool.NoAaveReserve.selector);
        pool.registerPosition(address(other), 1);
        // Idle works for any token.
        list(pool, address(other), 0);
        vm.startPrank(alice);
        other.approve(address(pool), type(uint256).max);
        vm.expectRevert(SealPool.PositionNotRegistered.selector);
        pool.deposit(address(other), 1e18, digest(1), 1, bytes32(0));
        pool.deposit(address(other), 1e18, digest(1), 0, bytes32(0));
        vm.stopPrank();
    }

    function test_aave_reserve_of_another_asset_rejected() public {
        MockERC20 other = new MockERC20();
        // A reserve whose aToken reports another underlying.
        MockAToken wrong = new MockAToken(address(aave), address(token));
        vm.mockCall(
            address(aave),
            abi.encodeWithSelector(IAaveV3.getReserveData.selector, address(other)),
            abi.encode(_reserve(address(wrong)))
        );
        vm.prank(manager);
        vm.expectRevert(SealPool.NoAaveReserve.selector);
        pool.registerPosition(address(other), 1);
    }

    function _reserve(address a) private pure returns (IAaveV3.ReserveData memory d) {
        d.aTokenAddress = a;
    }

    function test_aave_disabled_when_zero() public {
        SealPool p = new SealPool(
            verifier,
            hasher,
            IAaveV3(address(0)),
            IWETH(address(weth)),
            NO_BATCH,
            NO_CONSOLIDATE,
            manager
        );
        list(p, address(token), 0);
        list(p, address(0), 0);
        vm.prank(manager);
        vm.expectRevert(SealPool.AaveDisabled.selector);
        p.registerPosition(address(token), 1);
        vm.startPrank(alice);
        token.approve(address(p), type(uint256).max);
        vm.expectRevert(SealPool.AaveDisabled.selector);
        p.deposit(address(token), 1e18, digest(1), 1, bytes32(0));
        vm.expectRevert(SealPool.AaveDisabled.selector);
        p.deposit{ value: 1 ether }(address(0), 1 ether, digest(1), 1, bytes32(0));
        vm.expectRevert(SealPool.AaveDisabled.selector);
        p.positionId(address(token), 1);
        p.deposit(address(token), 1e18, digest(1), 0, bytes32(0));
        p.deposit{ value: 1 ether }(address(0), 1 ether, digest(2), 0, bytes32(0));
        vm.stopPrank();
        assertEq(p.nextIndex(), 2);
    }

    function test_constructor_checks() public {
        vm.expectRevert(SealPool.NoCode.selector);
        new SealPool(
            verifier,
            hasher,
            IAaveV3(address(0xbeef)),
            IWETH(address(0)),
            NO_BATCH,
            NO_CONSOLIDATE,
            manager
        );
        vm.expectRevert(SealPool.NoCode.selector);
        new SealPool(
            ITransactVerifier(address(0xbeef)),
            hasher,
            IAaveV3(address(0)),
            IWETH(address(0)),
            NO_BATCH,
            NO_CONSOLIDATE,
            manager
        );
        vm.expectRevert(SealPool.NoCode.selector);
        new SealPool(
            verifier,
            hasher,
            IAaveV3(address(0)),
            IWETH(address(0xbeef)),
            NO_BATCH,
            NO_CONSOLIDATE,
            manager
        );
        vm.expectRevert(SealPool.HasherSelfTestFailed.selector);
        new SealPool(
            verifier,
            address(token),
            IAaveV3(address(0)),
            IWETH(address(0)),
            NO_BATCH,
            NO_CONSOLIDATE,
            manager
        );
    }

    function test_usdt_style_token() public {
        NoReturnToken usdt = new NoReturnToken();
        aave.listReserve(address(usdt));
        list(pool, address(usdt), 0);
        list(pool, address(usdt), 1);
        usdt.mint(alice, 1e12);
        vm.startPrank(alice);
        usdt.approve(address(pool), 1e12);
        pool.deposit(address(usdt), 1e6, digest(1), 0, bytes32(0));
        pool.deposit(address(usdt), 2e6, digest(2), 1, bytes32(0));
        vm.stopPrank();
        assertEq(usdt.balanceOf(address(pool)), 1e6);
        withdraw(idOf(address(usdt), 0), 1e6, recipient, relayer, 1e3);
        assertEq(usdt.balanceOf(recipient), 1e6 - 1e3);
        assertEq(usdt.balanceOf(relayer), 1e3);
    }

    /// The commitment binds the position (token and mode), the shares and the precommitment.
    function test_commitment_binds_every_field() public view {
        bytes32 pre = digest(5);
        uint256 id = idOf(address(token), 0);
        bytes32 base = pool.noteCommitment(id, 7, pre);
        assertTrue(base != pool.noteCommitment(idOf(address(token), 1), 7, pre), "mode");
        assertTrue(base != pool.noteCommitment(idOf(address(0xdead), 0), 7, pre), "token");
        assertTrue(base != pool.noteCommitment(id, 8, pre), "shares");
        assertTrue(base != pool.noteCommitment(id, 7 + (1 << 112), pre), "top share limb");
        assertTrue(base != pool.noteCommitment(id, 7, digest(6)), "pre");
    }

    /// Vectors from seal_core::note::commitment (docs/SPEC.md §1.4) with
    /// pre[i] = 10^6·(i+1) + 7.
    function test_commitment_matches_rust() public view {
        string memory vectors = vm.readFile("test/fixtures/seal/blake3.json");
        bytes32[] memory cms = vm.parseJsonBytes32Array(vectors, ".commitments");
        bytes32 pre = vm.parseJsonBytes32(vectors, ".pre");
        assertEq(pool.noteCommitment(0, 1e18, pre), cms[0]);
        assertEq(
            pool.noteCommitment(
                idOf(address(0x1111111111111111111111111111111111111111), 1),
                123_456_789_012_345_678_901_234_567_890,
                pre
            ),
            cms[1]
        );
        assertEq(
            pool.noteCommitment(idOf(address(type(uint160).max), 1), type(uint128).max, pre),
            cms[2]
        );
    }

    function test_deposits_reach_a_committed_root() public {
        depositEth(alice, 1 ether);
        depositToken(alice, 1e18, 0);
        depositToken(alice, 1e18, 1);
        bytes32 r = pool.currentRoot();
        assertFalse(pool.knownRoot(r));
        assertEq(pool.commitRoot(), r);
        assertTrue(pool.knownRoot(r));
    }
}
