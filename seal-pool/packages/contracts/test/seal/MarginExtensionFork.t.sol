// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {IUniswapV3Factory} from "../../src/contracts/margin/IMarginSwap.sol";
import {MarginFees} from "../../src/contracts/margin/MarginFees.sol";
import {IMarginAave, IMarginWETH, MarginTypes} from "../../src/contracts/margin/MarginTypes.sol";
import {SealMarginAccount} from "../../src/contracts/margin/SealMarginAccount.sol";
import {SealPublicMarginAdapter} from "../../src/contracts/margin/SealPublicMarginAdapter.sol";

interface IForkWETH is IMarginWETH {
    function deposit() external payable;
}

interface IForkAaveModes {
    function getReservesList() external view returns (address[] memory);
    function getEModeCategoryCollateralBitmap(uint8 id) external view returns (uint128);
    function getEModeCategoryBorrowableBitmap(uint8 id) external view returns (uint128);
    function getUserEMode(address user) external view returns (uint256);
}

contract MarginExtensionForkTest is Test {
    address private constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address private constant WSTETH = 0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0;
    address private constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    IMarginAave private constant AAVE = IMarginAave(0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2);
    IUniswapV3Factory private constant FACTORY =
        IUniswapV3Factory(0x1F98431c8aD98523631AE4a59f267346ea31F984);

    SealPublicMarginAdapter private adapter;
    address private controller;

    function setUp() public {
        string memory rpc = vm.envOr("ETH_RPC_URL", string(""));
        vm.skip(bytes(rpc).length == 0);
        uint256 blockNumber = vm.envOr("FORK_BLOCK", uint256(0));
        if (blockNumber == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, blockNumber);

        controller = makeAddr("marginController");
        adapter = new SealPublicMarginAdapter(
            makeAddr("shieldedPool"), AAVE, FACTORY, new MarginFees(address(this), 0), IMarginWETH(WETH), IERC20(WSTETH)
        );
        vm.deal(controller, 2 ether);
        vm.startPrank(controller);
        IForkWETH(WETH).deposit{value: 2 ether}();
        IERC20(WETH).approve(address(adapter), type(uint256).max);
        vm.stopPrank();
    }

    function test_margin_open_and_close_with_aave_and_uniswap() public {
        MarginTypes.Action memory trade = _position(WETH, USDC, 500, MarginTypes.Operation.OPEN);
        trade.margin = 1 ether;
        trade.flashAmount = 0.1 ether;
        trade.maxDebt = 400e6;
        trade.maxSwapInput = trade.maxDebt;
        trade.maxFlashFee = 0.001 ether;
        trade.minHealthFactor = 1.5 ether;

        vm.prank(controller);
        adapter.execute(trade, "", "");
        SealMarginAccount account = SealMarginAccount(trade.account);
        assertGt(account.debtBalance(), 0);
        assertGt(account.healthFactor(), trade.minHealthFactor);
        assertEq(IERC20(WETH).allowance(trade.account, address(AAVE)), 0);
        assertEq(IERC20(USDC).allowance(trade.account, address(AAVE)), 0);

        trade.operation = MarginTypes.Operation.CLOSE;
        trade.nonce = 1;
        trade.margin = 0;
        trade.flashAmount = 0;
        trade.maxFlashFee = 1e6;
        trade.maxSwapInput = 0.3 ether;
        trade.minAssetsOut = 0.9 ether;
        uint256 before = IERC20(WETH).balanceOf(controller);
        vm.prank(controller);
        adapter.execute(trade, "", "");
        assertEq(account.debtBalance(), 0);
        assertGe(IERC20(WETH).balanceOf(controller) - before, trade.minAssetsOut);
        assertEq(IERC20(WETH).balanceOf(address(adapter)), 0);
    }

    function test_loop_and_unloop_with_lido_and_aave() public {
        MarginTypes.Action memory loop = _position(WSTETH, WETH, 100, MarginTypes.Operation.LOOP);
        loop.margin = 1 ether;
        loop.flashAmount = 0.1 ether;
        loop.maxDebt = 0.101 ether;
        loop.minHealthFactor = 1.5 ether;
        vm.prank(controller);
        adapter.execute(loop, "", "");

        SealMarginAccount account = SealMarginAccount(loop.account);
        assertApproxEqAbs(account.debtBalance(), loop.flashAmount, 3);
        assertGt(account.healthFactor(), loop.minHealthFactor);
        assertEq(IERC20(WETH).allowance(loop.account, address(AAVE)), 0);
        address aToken = AAVE.getReserveData(WSTETH).aTokenAddress;
        assertGt(IERC20(aToken).balanceOf(loop.account), 0);

        loop.operation = MarginTypes.Operation.UNLOOP;
        loop.nonce = 1;
        loop.margin = 0;
        loop.flashAmount = 0;
        loop.maxSwapInput = 0.2 ether;
        loop.minAssetsOut = 0.6 ether;
        vm.prank(controller);
        adapter.execute(loop, "", "");
        assertEq(account.debtBalance(), 0);
        assertEq(IERC20(aToken).balanceOf(loop.account), 0);
        assertGe(IERC20(WSTETH).balanceOf(controller), loop.minAssetsOut);
    }

    function test_first_open_selects_emode_and_a_later_open_cannot() public {
        uint8 category = _correlatedMode();
        deal(WSTETH, controller, 2 ether);
        vm.prank(controller);
        IERC20(WSTETH).approve(address(adapter), type(uint256).max);

        MarginTypes.Action memory trade = _position(WSTETH, WETH, 100, MarginTypes.Operation.OPEN);
        trade.margin = 1 ether;
        trade.flashAmount = 0.1 ether;
        trade.maxDebt = 0.15 ether;
        trade.maxSwapInput = trade.maxDebt;
        trade.maxFlashFee = 0.001 ether;
        trade.minHealthFactor = 1.5 ether;
        trade.eModeCategory = category;

        vm.prank(controller);
        adapter.execute(trade, "", "");
        SealMarginAccount account = SealMarginAccount(trade.account);
        IForkAaveModes modes = IForkAaveModes(address(AAVE));
        assertEq(modes.getUserEMode(trade.account), category);
        assertGt(account.debtBalance(), 0);
        assertGt(account.healthFactor(), trade.minHealthFactor);

        // The category is account-wide. Only the first action may select it.
        trade.nonce = 1;
        vm.prank(controller);
        vm.expectRevert(SealMarginAccount.UnusedEModeCategory.selector);
        adapter.execute(trade, "", "");
        assertEq(account.nonce(), 1);

        // Zero keeps the selected category for a later opening.
        uint256 debt = account.debtBalance();
        trade.eModeCategory = 0;
        vm.prank(controller);
        adapter.execute(trade, "", "");
        assertEq(modes.getUserEMode(trade.account), category);
        assertGt(account.debtBalance(), debt);
        assertGt(account.healthFactor(), trade.minHealthFactor);
    }

    function test_precreated_account_can_exit_through_another_fee_tier() public {
        MarginTypes.Action memory action = _position(WETH, USDC, 500, MarginTypes.Operation.ADD_COLLATERAL);
        vm.expectEmit(address(adapter));
        emit SealPublicMarginAdapter.PositionOpened(action.account, controller, action.salt);
        vm.expectEmit(address(adapter));
        emit SealPublicMarginAdapter.MarketAdded(action.account, WETH, USDC, 500);
        vm.expectEmit(address(adapter));
        emit SealPublicMarginAdapter.ControllerRevisionAdvanced(controller, 1);
        vm.prank(controller);
        assertEq(adapter.createAccount(action.salt, WETH, USDC, 500), action.account);
        assertTrue(adapter.markets(action.account, keccak256(abi.encode(WETH, USDC, uint24(500)))));
        assertTrue(adapter.pairs(action.account, keccak256(abi.encode(WETH, USDC))));

        action.margin = 1 ether;
        vm.prank(controller);
        adapter.execute(action, "", "");
        uint256 balanceBefore = IERC20(WETH).balanceOf(controller);

        // Only the opening tier is registered. The exit requires the pair alone.
        action.operation = MarginTypes.Operation.CLOSE;
        action.nonce = 1;
        action.margin = 0;
        action.poolFee = 3000;
        action.minAssetsOut = 0.99 ether;
        MarginTypes.Action[] memory exits = new MarginTypes.Action[](1);
        exits[0] = action;
        vm.prank(controller);
        uint256[] memory proceeds = adapter.executeBatch(exits, "");
        assertGe(proceeds[0], action.minAssetsOut);
        assertEq(IERC20(WETH).balanceOf(controller) - balanceBefore, proceeds[0]);
        assertFalse(adapter.markets(action.account, keccak256(abi.encode(WETH, USDC, action.poolFee))));
        assertEq(adapter.controllerRevision(controller), 3);
    }

    function test_batch_exit_requires_the_controller_and_an_opened_pair() public {
        MarginTypes.Action[] memory exits = new MarginTypes.Action[](1);
        exits[0] = _position(WETH, USDC, 500, MarginTypes.Operation.CLOSE);
        vm.prank(controller);
        address account = adapter.createAccount(exits[0].salt, WETH, USDC, 500);

        exits[0].controller = makeAddr("anotherController");
        vm.prank(exits[0].controller);
        vm.expectRevert(SealPublicMarginAdapter.WrongController.selector);
        adapter.executeBatch(exits, "");

        exits[0].controller = controller;
        exits[0].collateral = USDC;
        exits[0].debt = WETH;
        vm.prank(controller);
        vm.expectRevert(SealPublicMarginAdapter.UnknownMarket.selector);
        adapter.executeBatch(exits, "");
        assertEq(SealMarginAccount(account).nonce(), 0);
        assertEq(adapter.controllerRevision(controller), 1);
    }

    function test_exit_margin_and_expiry_validation_order() public {
        MarginTypes.Action memory action = _position(WETH, USDC, 500, MarginTypes.Operation.CLOSE);
        vm.startPrank(controller);
        adapter.createAccount(action.salt, WETH, USDC, 500);
        action.margin = 1;
        action.deadline = 0;
        MarginTypes.Action[] memory exits = new MarginTypes.Action[](1);
        exits[0] = action;
        vm.expectRevert(SealPublicMarginAdapter.UnexpectedMargin.selector);
        adapter.executeBatch(exits, "");
        vm.expectRevert(SealPublicMarginAdapter.ActionExpired.selector);
        adapter.execute(action, "", "");
        vm.stopPrank();
        assertEq(SealMarginAccount(action.account).nonce(), 0);
        assertEq(adapter.controllerRevision(controller), 1);
    }

    function test_failed_open_does_not_take_funds_or_create_account() public {
        MarginTypes.Action memory order = _position(WETH, USDC, 500, MarginTypes.Operation.OPEN);
        order.margin = 1 ether;
        order.flashAmount = 0.1 ether;
        order.maxDebt = 400e6;
        order.maxSwapInput = 1;
        order.maxFlashFee = 0.001 ether;
        uint256 before = IERC20(WETH).balanceOf(controller);

        vm.prank(controller);
        vm.expectRevert();
        adapter.execute(order, "", "");
        assertFalse(adapter.isAccount(order.account));
        assertEq(order.account.code.length, 0);
        assertEq(IERC20(WETH).balanceOf(controller), before);
        assertEq(IERC20(WETH).balanceOf(address(adapter)), 0);
    }

    /// @dev Read the live categories. Aave governance can renumber or retire them.
    function _correlatedMode() private view returns (uint8 category) {
        IForkAaveModes modes = IForkAaveModes(address(AAVE));
        address[] memory reserves = modes.getReservesList();
        uint256 collateralBit;
        uint256 debtBit;
        for (uint256 i; i < reserves.length; ++i) {
            if (reserves[i] == WSTETH) collateralBit = 2 ** i;
            if (reserves[i] == WETH) debtBit = 2 ** i;
        }
        for (uint8 id = 1; id < 64; ++id) {
            if (
                modes.getEModeCategoryCollateralBitmap(id) & collateralBit != 0
                    && modes.getEModeCategoryBorrowableBitmap(id) & debtBit != 0
            ) return id;
        }
        revert("No Aave eMode lists wstETH collateral with WETH debt");
    }

    function _position(address collateral, address debt, uint24 fee, MarginTypes.Operation operation)
        private
        view
        returns (MarginTypes.Action memory action)
    {
        bytes32 salt = keccak256(abi.encode(operation));
        action.operation = operation;
        action.account = adapter.accountFor(controller, salt);
        action.controller = controller;
        action.collateral = collateral;
        action.debt = debt;
        action.salt = salt;
        action.poolFee = fee;
        action.deadline = block.timestamp + 5 minutes;
    }
}
