// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IUniswapV3Factory} from "../../src/contracts/margin/IMarginSwap.sol";
import {MarginFees} from "../../src/contracts/margin/MarginFees.sol";
import {IMarginAave, MarginTypes} from "../../src/contracts/margin/MarginTypes.sol";
import {SealMarginAccount} from "../../src/contracts/margin/SealMarginAccount.sol";
import {SealPoolMarginAdapter} from "../../src/contracts/margin/SealPoolMarginAdapter.sol";
import {IAaveV3} from "../../src/contracts/seal/pool/IAaveV3.sol";
import {IWETH, SealPool} from "../../src/contracts/seal/pool/SealPool.sol";
import {TransactPV} from "../../src/contracts/seal/verifiers/TransactPV.sol";
import {MockTransactVerifier} from "./mocks/MockTransactVerifier.sol";
import {SealPoolBase} from "./SealPoolBase.sol";

abstract contract PoolMarginBase is SealPoolBase {
    SealPoolMarginAdapter internal adapter;
    MarginFees internal fees;
    uint256 internal key;
    address internal controller;

    function deployAdapter(address lending, address factory, address staking) internal {
        (controller, key) = makeAddrAndKey("fresh margin key");
        fees = new MarginFees(address(this), 0);
        adapter = new SealPoolMarginAdapter(
            pool, IMarginAave(lending), IUniswapV3Factory(factory), fees, IERC20(staking)
        );
    }

    function trade(
        address collateral,
        address debt,
        bytes32 salt
    ) internal view returns (MarginTypes.Action memory action) {
        action.account = adapter.accountFor(controller, salt);
        action.controller = controller;
        action.collateral = collateral;
        action.debt = debt;
        action.salt = salt;
        action.poolFee = 500;
        action.deadline = vm.getBlockTimestamp() + 1 hours;
        action.margin = 1 ether;
        action.flashAmount = 0.1 ether;
        action.maxDebt = 400e6;
        action.maxSwapInput = action.maxDebt;
        action.maxFlashFee = 0.001 ether;
        action.minHealthFactor = 1.5 ether;
    }

    function sign(MarginTypes.Action memory action) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, adapter.actionHash(action));
        return abi.encodePacked(r, s, v);
    }

    function spend(
        MarginTypes.Action memory action,
        TransactPV.Statement memory inputs
    ) internal view returns (SealPoolMarginAdapter.Spend memory authorization) {
        authorization.pv = encodeStatement(
            inputs,
            TransactPV.Ctx(
                address(adapter),
                action.relayer,
                action.relayerFee,
                adapter.actionHash(action),
                authorization.memoHash,
                authorization.hint,
                action.deadline
            )
        );
    }
}

contract PoolMarginTest is PoolMarginBase {
    MarginTypes.Action private order;
    TransactPV.Statement private statement;

    function setUp() public override {
        super.setUp();
        deployAdapter(address(aave), address(this), address(0));
        depositEth(alice, 1 ether);
        statement = newStatement(0, 1 ether);
        order = trade(address(weth), address(token), statement.nullifiers[0]);
        IAaveV3.ReserveData memory reserve = aave.getReserveData(address(token));
        reserve.variableDebtTokenAddress = address(token);
        vm.mockCall(address(aave), abi.encodeCall(IAaveV3.getReserveData, (address(token))), abi.encode(reserve));
    }

    function test_failed_market_execution_rolls_back_spend_and_clone() public {
        checkFailedOpening();
    }

    function checkFailedOpening() private {
        vm.mockCall(address(aave), IMarginAave.flashLoanSimple.selector, "");
        bytes memory signature = sign(order);
        SealPoolMarginAdapter.Spend memory proof = spend(order, statement);
        vm.expectRevert(SealMarginAccount.FlashCallbackMissing.selector);
        adapter.fund(order, signature, proof);
        assertFalse(pool.nullifierSpent(order.salt));
        assertEq(pool.totalShares(0), 1 ether);
        assertEq(address(pool).balance, 1 ether);
        assertEq(order.account.code.length, 0);
    }

    function test_first_open_keeps_allowed_collateral_and_rolls_back_on_failure() public {
        // Reserve 127 is eligible. Reserve 65 is counted but excluded. The two maps index them differently.
        order.eModeCategory = 47;
        uint256 flags = (uint256(1) << 255) | (uint256(1) << 131);
        vm.mockCall(address(aave), abi.encodeCall(IMarginAave.getUserConfiguration, (order.account)), abi.encode(flags));
        vm.mockCall(address(aave), abi.encodeCall(IMarginAave.getIsEModeCategoryIsolated, (47)), abi.encode(true));
        vm.mockCall(
            address(aave), abi.encodeCall(IMarginAave.getEModeCategoryCollateralBitmap, (47)), abi.encode(uint128(1) << 127)
        );
        address foreign = makeAddr("foreign reserve");
        vm.mockCall(address(aave), abi.encodeCall(IMarginAave.getReserveAddressById, (65)), abi.encode(foreign));
        bytes memory disable = abi.encodeCall(IMarginAave.setUserUseReserveAsCollateral, (foreign, false));
        vm.mockCall(address(aave), disable, "");
        vm.expectCall(address(aave), disable, 1);
        vm.mockCall(address(aave), IMarginAave.getUserEMode.selector, abi.encode(uint256(0)));
        vm.mockCall(address(aave), abi.encodeCall(IMarginAave.setUserEMode, (47)), "");
        checkFailedOpening();
    }

    function test_funding_cannot_report_exit_proceeds_or_fees() public {
        vm.mockCall(adapter.IMPLEMENTATION(), SealMarginAccount.execute.selector, abi.encode(1, 0));
        rejectOrder(SealPoolMarginAdapter.InvalidFunding.selector);
        vm.mockCall(adapter.IMPLEMENTATION(), SealMarginAccount.execute.selector, abi.encode(0, 1));
        rejectOrder(SealPoolMarginAdapter.InvalidFunding.selector);
        assertFalse(pool.nullifierSpent(order.salt));
        assertEq(order.account.code.length, 0);
    }

    function test_idle_refund_must_mint_exact_shares() public {
        order.margin = 0.9 ether;
        order.refundPrecommitment = uint256(digest(11));
        order.recoveryHash = digest(12);
        vm.mockCall(adapter.IMPLEMENTATION(), SealMarginAccount.execute.selector, abi.encode(0, 0));
        vm.mockCall(address(pool), SealPool.deposit.selector, abi.encode(digest(13), 0.1 ether - 1));
        rejectOrder(SealPoolMarginAdapter.InexactTransfer.selector);
        assertFalse(pool.nullifierSpent(order.salt));
        assertEq(pool.totalShares(0), 1 ether);
    }

    function test_proof_and_controller_must_authorize_the_same_order() public {
        bytes memory signature = sign(order);
        SealPoolMarginAdapter.Spend memory proof = spend(order, statement);
        order.maxDebt++;
        vm.expectRevert(SealPoolMarginAdapter.InvalidController.selector);
        adapter.fund(order, signature, proof);
        signature = sign(order);
        vm.expectRevert(SealPool.ContextMismatch.selector);
        adapter.fund(order, signature, proof);
        verifier.setAccept(false);
        proof = spend(order, statement);
        vm.expectRevert(abi.encodeWithSelector(MockTransactVerifier.VerifyFailed.selector, 0));
        adapter.fund(order, signature, proof);
        assertFalse(pool.nullifierSpent(order.salt));
    }

    function test_donations_cannot_cover_a_funding_shortfall() public {
        weth.mint(address(adapter), 1 ether);
        vm.deal(address(adapter), 1 ether);
        order.margin++;
        bytes memory signature = sign(order);
        SealPoolMarginAdapter.Spend memory proof = spend(order, statement);
        vm.expectRevert(SealPoolMarginAdapter.InvalidFunding.selector);
        adapter.fund(order, signature, proof);
        assertEq(address(adapter).balance, 1 ether);
        assertEq(weth.balanceOf(address(adapter)), 1 ether);
        assertFalse(pool.nullifierSpent(order.salt));
    }

    function test_rejects_unsafe_or_misdirected_funding() public {
        order.minHealthFactor = 1 ether;
        rejectOrder(SealPoolMarginAdapter.InvalidAction.selector);
        order.minHealthFactor = 1.5 ether;
        order.relayerFee = 1;
        rejectOrder(SealPoolMarginAdapter.InvalidRelayer.selector);
        order.relayer = relayer;
        rejectOrder(SealPoolMarginAdapter.InvalidRelayer.selector);
        order.relayerFee = 0;
        // A sponsor paid separately in USDC must still be the sender.
        rejectOrder(SealPoolMarginAdapter.InvalidRelayer.selector);
        order.relayer = address(0);
        order.settlementPosition = address(token);
        rejectOrder(SealPoolMarginAdapter.InvalidSettlement.selector);
        order.settlementPosition = address(0);
        order.salt = digest(123);
        order.account = adapter.accountFor(controller, order.salt);
        rejectOrder(SealPoolMarginAdapter.InvalidAccount.selector);
    }

    function rejectOrder(bytes4 reason) private {
        bytes memory signature = sign(order);
        SealPoolMarginAdapter.Spend memory proof = spend(order, statement);
        vm.expectRevert(reason);
        adapter.fund(order, signature, proof);
    }
}

/// Real Aave, Uniswap and Lido. Only proof verification is stubbed here.
/// The Node fork suite covers proof verification and word-based recovery.
contract PoolMarginForkTest is PoolMarginBase {
    address private constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address private constant WSTETH = 0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0;
    address private constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address private constant AAVE = 0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2;
    address private constant FACTORY = 0x1F98431c8aD98523631AE4a59f267346ea31F984;

    function setUp() public override {
        string memory rpc = vm.envOr("ETH_RPC_URL", string(""));
        vm.skip(bytes(rpc).length == 0);
        uint256 height = vm.envOr("FORK_BLOCK", uint256(0));
        if (height == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, height);
        vm.deal(alice, 10 ether);
        pool = new SealPool(new MockTransactVerifier(), deployCode("Poseidon1KB16.sol:Poseidon1KB16"),
            IAaveV3(AAVE), IWETH(WETH), NO_BATCH, NO_CONSOLIDATE, manager);
        list(pool, address(0), 0);
        list(pool, address(0), 1);
        list(pool, WSTETH, 0);
        list(pool, USDC, 0);
        deployAdapter(AAVE, FACTORY, WSTETH);
    }

    function test_reduce_with_relayer_fee_and_reject_bad_settlement() public {
        depositEth(alice, 1 ether);
        TransactPV.Statement memory statement = newStatement(0, 1 ether);
        MarginTypes.Action memory action = trade(WETH, USDC, statement.nullifiers[0]);
        adapter.fund(action, sign(action), spend(action, statement));
        SealMarginAccount account = SealMarginAccount(action.account);
        uint256 debt = account.debtBalance();

        action.operation = MarginTypes.Operation.REDUCE;
        action.nonce = 1;
        action.margin = 0;
        action.flashAmount = debt / 2;
        action.maxFlashFee = 1e6;
        action.withdrawAmount = 0.2 ether;
        action.maxSwapInput = 0.1 ether;
        action.minAssetsOut = 0.09 ether;
        action.outputPrecommitment = uint256(digest(nonce++));
        action.relayer = relayer;
        action.relayerFee = 0.001 ether;
        bytes memory signature = sign(action);
        vm.prank(relayer);
        vm.expectRevert(SealPoolMarginAdapter.InvalidSettlement.selector);
        adapter.settle(action, signature);
        assertEq(account.nonce(), 1);
        assertEq(account.debtBalance(), debt);

        action.recoveryHash = digest(nonce++);
        signature = sign(action);
        vm.prank(relayer);
        adapter.settle(action, signature);
        assertEq(IERC20(WETH).balanceOf(relayer), action.relayerFee);
        assertApproxEqAbs(account.debtBalance(), debt - action.flashAmount, 2);
        assertGe(pool.totalShares(0), action.minAssetsOut);
        assertEq(IERC20(WETH).balanceOf(address(adapter)), 0);
    }

    function test_topup_repay_return_excess_and_defer_close() public {
        fees.scheduleFees(10, 0);
        skip(fees.DELAY());
        fees.activateFees();
        depositEth(alice, 1 ether);
        TransactPV.Statement memory statement = newStatement(0, 1 ether);
        MarginTypes.Action memory action = trade(WETH, USDC, statement.nullifiers[0]);
        adapter.fund(action, sign(action), spend(action, statement));
        SealMarginAccount account = SealMarginAccount(action.account);
        uint256 health = account.healthFactor();

        depositEth(alice, 0.1 ether);
        action.operation = MarginTypes.Operation.ADD_COLLATERAL;
        action.nonce++;
        action.margin = 0.1 ether;
        action.flashAmount = 0;
        adapter.fund(action, sign(action), spend(action, newStatement(0, action.margin)));
        assertGt(account.healthFactor(), health);

        uint256 debt = account.debtBalance();
        uint256 amount = debt + 50e6;
        deal(USDC, alice, amount);
        vm.startPrank(alice);
        IERC20(USDC).approve(address(pool), amount);
        pool.deposit(USDC, amount, digest(nonce++), 0, digest(nonce++));
        vm.stopPrank();
        action.operation = MarginTypes.Operation.REPAY;
        action.nonce++;
        action.margin = amount;
        action.refundPrecommitment = uint256(digest(nonce++));
        action.recoveryHash = digest(nonce++);
        action.minRefundShares = 49e6;
        action.settlementPosition = USDC;
        bytes32 commitment = adapter.fund(action, sign(action), spend(action, newStatement(uint160(USDC), amount)));
        assertNotEq(commitment, bytes32(0));
        assertEq(account.debtBalance(), 0);
        assertApproxEqAbs(pool.totalShares(uint160(USDC)), 50e6, 2);
        assertEq(IERC20(USDC).allowance(address(adapter), address(pool)), 0);

        action.operation = MarginTypes.Operation.CLOSE;
        action.nonce++;
        action.margin = 0;
        action.refundPrecommitment = 0;
        action.recoveryHash = 0;
        action.minRefundShares = 0;
        action.settlementPosition = address(0);
        action.minAssetsOut = 1 ether;
        action.maxProtocolFee = 0.01 ether;
        action.pendingShield = true;
        adapter.settle(action, sign(action));
        uint256 pending = account.pendingAssets();
        assertGt(pending, action.minAssetsOut);
        uint256 fee = adapter.protocolFees(IERC20(WETH));
        assertGt(fee, 0);
        assertEq(pool.totalShares(0), 0);

        action.operation = MarginTypes.Operation.SHIELD;
        action.nonce++;
        action.pendingShield = false;
        action.maxProtocolFee = 0;
        action.outputPrecommitment = uint256(digest(nonce++));
        action.recoveryHash = digest(nonce++);
        adapter.settle(action, sign(action));
        assertEq(pool.totalShares(0), pending);
        assertEq(account.pendingAssets(), 0);
        assertEq(adapter.claimFees(IERC20(WETH)), fee);
        assertEq(IERC20(WETH).balanceOf(address(adapter)), 0);
    }

    function test_loop_from_aave_note_and_unloop_into_wsteth() public {
        vm.prank(alice);
        (, uint256 shares) = pool.deposit{value: 1.1 ether}(address(0), 1.1 ether, digest(nonce++), 1, digest(nonce++));
        TransactPV.Statement memory statement = newStatement(1 << 160, shares);
        MarginTypes.Action memory action = trade(WSTETH, WETH, statement.nullifiers[0]);
        action.operation = MarginTypes.Operation.LOOP;
        action.poolFee = 100;
        action.maxDebt = 0.101 ether;
        action.minAssetsOut = 0.6 ether;
        action.refundPrecommitment = uint256(digest(nonce++));
        action.recoveryHash = digest(nonce++);
        action.minRefundShares = 0.09 ether;
        adapter.fund(action, sign(action), spend(action, statement));
        assertApproxEqAbs(pool.totalShares(0), 0.1 ether, 3);
        action.operation = MarginTypes.Operation.UNLOOP;
        action.nonce++;
        action.margin = 0;
        action.flashAmount = 0;
        action.maxSwapInput = 0.2 ether;
        action.refundPrecommitment = 0;
        action.minRefundShares = 0;
        action.outputPrecommitment = uint256(digest(nonce++));
        action.recoveryHash = digest(nonce++);
        action.settlementPosition = WSTETH;
        adapter.settle(action, sign(action));
        assertEq(SealMarginAccount(action.account).debtBalance(), 0);
        assertGt(pool.totalShares(uint160(WSTETH)), action.minAssetsOut);
        assertEq(IERC20(WSTETH).allowance(address(adapter), address(pool)), 0);
    }
}
