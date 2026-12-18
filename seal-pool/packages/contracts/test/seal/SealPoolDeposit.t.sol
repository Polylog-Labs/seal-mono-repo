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
        bytes32 precommitment = digest(77);
        bytes32 want = pool.noteCommitment(0, 1 ether, precommitment);
        vm.expectEmit(address(pool));
        emit SealPool.Deposit(0, want, 0, 1 ether, 1 ether, hint);
        vm.prank(alice);
        (bytes32 commitment, uint256 shares) =
            pool.deposit{ value: 1 ether }(address(0), 1 ether, precommitment, 0, hint);
        assertEq(commitment, want);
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

    function test_deposit_rejects_bad_inputs() public {
        vm.startPrank(alice);
        vm.expectRevert(SealPool.ZeroPrecommitment.selector);
        pool.deposit(address(token), 1, bytes32(0), 0, bytes32(0));
        vm.expectRevert(SealPool.NonCanonicalPrecommitment.selector);
        pool.deposit(address(token), 1, bytes32(uint256(0x7f000001)), 0, bytes32(0));
        vm.expectRevert(SealPool.NonCanonicalPrecommitment.selector);
        pool.deposit(address(token), 1, bytes32(uint256(0x7f000001) << 224), 0, bytes32(0));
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
        FeeOnTransferToken feeToken = new FeeOnTransferToken();
        aave.listReserve(address(feeToken));
        list(pool, address(feeToken), 0);
        list(pool, address(feeToken), 1);
        feeToken.mint(alice, 1e20);
        vm.startPrank(alice);
        feeToken.approve(address(pool), type(uint256).max);
        vm.expectRevert(SealPool.InexactTransfer.selector);
        pool.deposit(address(feeToken), 1e18, digest(1), 0, bytes32(0));
        vm.expectRevert(SealPool.InexactTransfer.selector);
        pool.deposit(address(feeToken), 1e18, digest(1), 1, bytes32(0));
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
        SealPool targetPool = new SealPool(
            verifier,
            hasher,
            IAaveV3(address(0)),
            IWETH(address(weth)),
            NO_BATCH,
            NO_CONSOLIDATE,
            manager
        );
        list(targetPool, address(token), 0);
        list(targetPool, address(0), 0);
        vm.prank(manager);
        vm.expectRevert(SealPool.AaveDisabled.selector);
        targetPool.registerPosition(address(token), 1);
        vm.startPrank(alice);
        token.approve(address(targetPool), type(uint256).max);
        vm.expectRevert(SealPool.AaveDisabled.selector);
        targetPool.deposit(address(token), 1e18, digest(1), 1, bytes32(0));
        vm.expectRevert(SealPool.AaveDisabled.selector);
        targetPool.deposit{ value: 1 ether }(address(0), 1 ether, digest(1), 1, bytes32(0));
        vm.expectRevert(SealPool.AaveDisabled.selector);
        targetPool.positionId(address(token), 1);
        targetPool.deposit(address(token), 1e18, digest(1), 0, bytes32(0));
        targetPool.deposit{ value: 1 ether }(address(0), 1 ether, digest(2), 0, bytes32(0));
        vm.stopPrank();
        assertEq(targetPool.nextIndex(), 2);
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
        bytes32 precommitment = digest(5);
        uint256 id = idOf(address(token), 0);
        bytes32 base = pool.noteCommitment(id, 7, precommitment);
        assertTrue(base != pool.noteCommitment(idOf(address(token), 1), 7, precommitment), "mode");
        assertTrue(base != pool.noteCommitment(idOf(address(0xdead), 0), 7, precommitment), "token");
        assertTrue(base != pool.noteCommitment(id, 8, precommitment), "shares");
        assertTrue(base != pool.noteCommitment(id, 7 + (1 << 112), precommitment), "top share limb");
        assertTrue(base != pool.noteCommitment(id, 7, digest(6)), "pre");
    }

    /// Vectors from seal_core::note::commitment (docs/SPEC.md §1.4) with
    /// pre[i] = 10^6·(i+1) + 7.
    function test_commitment_matches_rust() public view {
        bytes32 precommitment = 0x000f4247001e8487002dc6c7003d0907004c4b47005b8d87006acfc7007a1207;
        assertEq(pool.noteCommitment(0, 1e18, precommitment), RUST_CM_ETH);
        assertEq(
            pool.noteCommitment(
                idOf(address(0x1111111111111111111111111111111111111111), 1),
                123_456_789_012_345_678_901_234_567_890,
                precommitment
            ),
            RUST_CM_AAVE
        );
        assertEq(
            pool.noteCommitment(idOf(address(type(uint160).max), 1), type(uint128).max, precommitment),
            RUST_CM_MAX
        );
    }

    bytes32 internal constant RUST_CM_ETH =
        0x6c14fa81763534402e0004856ae3c30110a866d8060c46353a283c21115805c4;
    bytes32 internal constant RUST_CM_AAVE =
        0x1834e3e5630b56c069ffd9dd7005a7c2180cf9df08f3436c70966d5205b413cc;
    bytes32 internal constant RUST_CM_MAX =
        0x1ae497087bce530633b51cc3535153b264a1d7895886d1fd3e01e6294fe5473e;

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
