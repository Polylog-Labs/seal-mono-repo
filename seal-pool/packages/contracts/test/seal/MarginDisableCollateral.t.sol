// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {IMarginAave, MarginTypes} from "../../src/contracts/margin/MarginTypes.sol";
import {SealMarginAccount} from "../../src/contracts/margin/SealMarginAccount.sol";
import {SealPoolMarginAdapter} from "../../src/contracts/margin/SealPoolMarginAdapter.sol";
import {SealPublicMarginAdapter} from "../../src/contracts/margin/SealPublicMarginAdapter.sol";
import {TransactPV} from "../../src/contracts/seal/verifiers/TransactPV.sol";
import {
    IForkPriceFeed,
    LtvValidationFailed,
    PoolMarginForkBase,
    PublicMarginForkBase
} from "./MarginForeignAssetsFork.t.sol";
import {PoolMarginBase} from "./SealPoolMarginAdapter.t.sol";

/// Aave's Errors.InvalidCollateralInEmode.
error InvalidCollateralInEmode(address reserve, uint256 categoryId);

/// While a counted collateral has LTV zero, Aave refuses withdrawals of other collateral that leave debt.
/// While any asset counts that an isolated eMode excludes, Aave refuses that eMode. The controller can stop
/// counting an asset that a stranger supplied.
contract MarginDisableCollateralForkTest is PublicMarginForkBase {
    function test_controller_disables_zero_ltv_dust_to_exit_two_markets() public {
        bytes32 salt = keccak256("two markets");
        address account = open(wrappedEth, usdc, 500, salt, 5 ether, 5 ether);
        open(btc, wrappedEth, 500, salt, 0.1e8, 0.1e8);
        supplyFor(cbEth, 10, account);
        freeze(cbEth);
        MarginTypes.Action[] memory closes = new MarginTypes.Action[](2);
        closes[0] = closeAction(wrappedEth, usdc, 500, salt);
        closes[1] = closeAction(btc, wrappedEth, 500, salt);
        closes[1].nonce = closes[0].nonce + 1;
        vm.prank(user);
        vm.expectRevert(LtvValidationFailed.selector);
        adapter.executeBatch(closes, "");

        vm.expectRevert(abi.encodeWithSelector(SealPublicMarginAdapter.UnknownAccount.selector, stranger));
        adapter.disableCollateral(stranger, cbEth);
        vm.prank(stranger);
        vm.expectRevert(SealPublicMarginAdapter.Unauthorized.selector);
        adapter.disableCollateral(account, cbEth);
        // The selected market is the one the account executed last.
        vm.prank(user);
        vm.expectRevert(SealMarginAccount.SelectedCollateral.selector);
        adapter.disableCollateral(account, btc);

        uint256 revision = adapter.controllerRevision(user);
        vm.expectEmit(address(adapter));
        emit SealPublicMarginAdapter.CollateralDisabled(account, cbEth);
        vm.prank(user);
        adapter.disableCollateral(account, cbEth);
        assertFalse(counts(cbEth, account));
        assertEq(adapter.controllerRevision(user), revision + 1);
        vm.prank(user);
        adapter.executeBatch(closes, "");
        assertEq(uint256(status(account)), uint256(SealMarginAccount.Status.CLOSED));
    }

    /// Ethereum only. A partial UNLOOP withdraws collateral and leaves debt.
    function test_controller_disables_zero_ltv_dust_to_unloop_partially() public {
        vm.skip(!eth);
        bytes32 salt = keccak256("loop");
        address account = adapter.accountFor(user, salt);
        run(loopAction(salt, 2 ether, 6 ether));
        address aaveToken = 0x7Fc66500c84A76Ad7e9c93437bFc5Ac33E2DDaE9;
        supplyFor(aaveToken, 1e9, account);
        freeze(aaveToken);
        MarginTypes.Action memory unloop = unloopAction(salt);
        unloop.flashAmount = 1 ether;
        unloop.withdrawAmount = convert(wrappedEth, wstEth, 1 ether) * 101 / 100;
        unloop.maxSwapInput = unloop.withdrawAmount;
        vm.prank(user);
        vm.expectRevert(LtvValidationFailed.selector);
        adapter.execute(unloop, "", "");

        vm.prank(user);
        adapter.disableCollateral(account, aaveToken);
        run(unloop);
        assertApproxEqAbs(SealMarginAccount(account).debtBalanceOf(wrappedEth), 5 ether, 0.01 ether);
    }

    /// Ethereum only. Aave's eModes 47 and 48 are isolated. WETH supplied for the future account address made
    /// the account's first OPEN in those eModes revert. The public route can create the account first.
    function test_controller_disables_planted_collateral_before_isolated_emode_open() public {
        vm.skip(!eth);
        address susde = 0x9D39A5DE30e57443BfF2A8307A4256c8797A3497;
        address usdt = 0xdAC17F958D2ee523a2206206994597C13D831ec7;
        bytes32 salt = keccak256("isolated emode");
        address account = adapter.accountFor(user, salt);
        supplyFor(wrappedEth, 10, account);
        // The sUSDe/USDT pool sells only about 0.012 sUSDe at the fork block, so the flash is small.
        MarginTypes.Action memory first = openAction(susde, usdt, 100, salt, 50 ether, 0.0001 ether);
        first.maxDebt = first.maxDebt * 110 / 102;
        first.maxSwapInput = first.maxDebt;
        first.eModeCategory = 47;
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(InvalidCollateralInEmode.selector, wrappedEth, 47));
        adapter.execute(first, "", "");

        vm.startPrank(user);
        adapter.createAccount(salt, susde, usdt, 100);
        adapter.disableCollateral(account, wrappedEth);
        vm.stopPrank();
        run(first);
        assertEq(lending.getUserEMode(account), 47);
        assertTrue(counts(susde, account));
        assertFalse(counts(wrappedEth, account));
    }
}

contract PoolMarginDisableCollateralForkTest is PoolMarginForkBase {
    /// A pool-funded account cannot disable foreign collateral in a separate call before its first OPEN.
    function test_first_private_open_enters_isolated_emode_with_foreign_collateral() public {
        vm.skip(!eth);
        address susde = 0x9D39A5DE30e57443BfF2A8307A4256c8797A3497;
        address usdt = 0xdAC17F958D2ee523a2206206994597C13D831ec7;
        uint256 margin = 50 ether;
        list(pool, susde, 0);
        deal(susde, alice, margin);
        vm.startPrank(alice);
        IERC20(susde).approve(address(pool), margin);
        pool.deposit(susde, margin, digest(nonce++), 0, bytes32(0));
        vm.stopPrank();

        TransactPV.Statement memory statement = newStatement(idOf(susde, 0), margin);
        MarginTypes.Action memory order = trade(susde, usdt, statement.nullifiers[0]);
        order.settlementPosition = susde;
        order.poolFee = 100;
        order.margin = margin;
        order.flashAmount = 0.0001 ether;
        order.maxDebt = convert(susde, usdt, order.flashAmount) * 110 / 100;
        order.maxSwapInput = order.maxDebt;
        order.eModeCategory = 47;
        supplyFor(wrappedEth, 10, order.account);
        supplyFor(cbEth, 10, order.account);
        assertTrue(counts(wrappedEth, order.account));
        assertTrue(counts(cbEth, order.account));

        adapter.fund(order, sign(order), spend(order, statement));
        assertTrue(pool.nullifierSpent(order.salt));
        assertEq(lending.getUserEMode(order.account), 47);
        assertTrue(counts(susde, order.account));
        assertFalse(counts(wrappedEth, order.account));
        assertFalse(counts(cbEth, order.account));
        assertEq(SealMarginAccount(order.account).nonce(), 1);
    }

    function test_signed_request_restores_reduce_with_a_failing_feed() public {
        MarginTypes.Action memory order = privateReduce(privateOpen(1 ether, 0.5 ether));
        supplyFor(cbEth, 10, order.account);
        assertTrue(counts(cbEth, order.account));
        vm.mockCallRevert(oracle.getSourceOfAsset(cbEth), abi.encodeCall(IForkPriceFeed.latestAnswer, ()), "down");
        bytes memory orderSignature = sign(order);
        vm.expectRevert(bytes("down"));
        adapter.settle(order, orderSignature);
        disableForeignCollateral(order);
        adapter.settle(order, orderSignature);
        assertEq(SealMarginAccount(order.account).nonce(), 2);
    }

    function test_signed_request_disables_zero_ltv_dust() public {
        MarginTypes.Action memory order = privateOpen(1 ether, 0.5 ether);
        supplyFor(cbEth, 10, order.account);
        freeze(cbEth);
        order = privateReduce(order);
        bytes memory orderSignature = sign(order);
        vm.expectRevert(LtvValidationFailed.selector);
        adapter.settle(order, orderSignature);

        disableForeignCollateral(order);
        adapter.settle(order, orderSignature);
        assertEq(SealMarginAccount(order.account).nonce(), 2);
    }

    function disableForeignCollateral(MarginTypes.Action memory order) private {
        SealPoolMarginAdapter.DisableCollateral memory request = SealPoolMarginAdapter.DisableCollateral({
            account: order.account,
            controller: controller,
            salt: order.salt,
            asset: cbEth,
            deadline: block.timestamp + 1 hours
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, adapter.disableCollateralHash(request));
        bytes memory signature = abi.encodePacked(r, s, v);
        // Anyone may submit the request, and submitting it again changes nothing.
        vm.prank(stranger);
        adapter.disableCollateral(request, signature);
        assertFalse(counts(cbEth, order.account));
        adapter.disableCollateral(request, signature);
        assertEq(SealMarginAccount(order.account).nonce(), 1);
    }
}

/// The signed request against a mock Aave pool.
contract PoolMarginDisableCollateralTest is PoolMarginBase {
    SealPoolMarginAdapter.DisableCollateral private request;
    address private asset = makeAddr("asset a stranger supplied");

    function setUp() public override {
        super.setUp();
        deployAdapter(address(aave), address(this), address(0));
        bytes32 salt = digest(77);
        address account = adapter.accountFor(controller, salt);
        // The adapter deploys each account as an EIP-1167 clone of its implementation.
        vm.etch(
            account,
            abi.encodePacked(hex"363d3d373d3d3d363d73", adapter.IMPLEMENTATION(), hex"5af43d82803e903d91602b57fd5bf3")
        );
        vm.prank(address(adapter));
        SealMarginAccount(account).initialize(controller, IERC20(address(weth)), IERC20(address(token)), 500);
        request = SealPoolMarginAdapter.DisableCollateral(account, controller, salt, asset, block.timestamp + 1 hours);
    }

    function test_request_digest_is_eip712() public view {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("SEAL Pool Margin"),
                keccak256("1"),
                block.chainid,
                address(adapter)
            )
        );
        bytes32 message = keccak256(
            abi.encode(
                keccak256(
                    "DisableCollateral(address account,address controller,bytes32 salt,address asset,uint256 deadline)"
                ),
                request.account,
                request.controller,
                request.salt,
                request.asset,
                request.deadline
            )
        );
        assertEq(adapter.disableCollateralHash(request), keccak256(abi.encodePacked("\x19\x01", domain, message)));
    }

    function test_anyone_submits_the_controllers_request() public {
        bytes memory signature = signRequest(key);
        bytes memory call = abi.encodeCall(IMarginAave.setUserUseReserveAsCollateral, (asset, false));
        vm.mockCall(address(aave), call, "");
        vm.expectCall(address(aave), call);
        vm.expectEmit(address(adapter));
        emit SealPoolMarginAdapter.CollateralDisabled(request.account, asset);
        vm.prank(relayer);
        adapter.disableCollateral(request, signature);
    }

    function test_account_keeps_its_selected_collateral() public {
        request.asset = address(weth);
        bytes memory signature = signRequest(key);
        vm.expectRevert(SealMarginAccount.SelectedCollateral.selector);
        adapter.disableCollateral(request, signature);
    }

    function test_rejects_expired_forged_or_misdirected_requests() public {
        bytes memory signature = signRequest(key);
        vm.warp(request.deadline + 1);
        vm.expectRevert(SealPoolMarginAdapter.InvalidAction.selector);
        adapter.disableCollateral(request, signature);

        request.deadline = block.timestamp + 1 hours;
        (, uint256 otherKey) = makeAddrAndKey("another margin key");
        signature = signRequest(otherKey);
        vm.expectRevert(SealPoolMarginAdapter.InvalidController.selector);
        adapter.disableCollateral(request, signature);
        signature = signRequest(key);
        request.asset = address(token);
        vm.expectRevert(SealPoolMarginAdapter.InvalidController.selector);
        adapter.disableCollateral(request, signature);

        // The controller's account at another salt, which does not exist yet.
        request.asset = asset;
        request.salt = digest(78);
        signature = signRequest(key);
        vm.expectRevert(SealPoolMarginAdapter.InvalidAccount.selector);
        adapter.disableCollateral(request, signature);
        request.account = adapter.accountFor(controller, request.salt);
        signature = signRequest(key);
        vm.expectRevert(SealPoolMarginAdapter.InvalidAccount.selector);
        adapter.disableCollateral(request, signature);
    }

    function signRequest(uint256 privateKey) private view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(privateKey, adapter.disableCollateralHash(request));
        return abi.encodePacked(r, s, v);
    }
}
